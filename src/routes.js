/**
 * Subsonic API 路由 — 挂载于 /rest/*。
 *
 * 全部端点同时支持有无 .view 两种写法，以及 GET/POST/HEAD 方法。
 * 每个端点把 Subsonic 请求翻译为 lemon-music 私有 REST 调用。
 */
import { Readable } from 'node:stream';
import express from 'express';

import { config } from './config.js';
import { sendOk, sendError, ERR } from './respond.js';
import { authMiddleware } from './auth.js';
import {
  encodeArtistId,
  decodeArtistId,
  encodeAlbumId,
  decodeAlbumId,
  isAlbumId,
  isArtistId,
  toChild,
  toArtist,
  toAlbum,
  toPlaylistMeta,
  groupArtistsByIndex,
  UNKNOWN_ALBUM,
  UNKNOWN_ARTIST,
} from './mappers.js';
import { LemonApiError } from './lemon-client.js';

// ========== 参数读取工具 ==========

/**
 * 读取字符串参数。
 * @param {object} params
 * @param {string} key
 * @param {string} [def]
 * @returns {string}
 */
function pStr(params, key, def = '') {
  const v = params?.[key];
  if (v === undefined || v === null) return def;
  return String(Array.isArray(v) ? v[0] : v);
}

/**
 * 读取整数参数。
 * @param {object} params
 * @param {string} key
 * @param {number} [def]
 * @returns {number}
 */
function pInt(params, key, def = 0) {
  const n = Number.parseInt(pStr(params, key, ''), 10);
  return Number.isFinite(n) ? n : def;
}

/**
 * 读取字符串数组参数（多个同名参数或逗号分隔）。
 * @param {object} params
 * @param {string} key
 * @returns {string[]}
 */
function pStrArray(params, key) {
  const v = params?.[key];
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Fisher-Yates 洗牌（返回新数组）。
 * @param {Array} list
 * @returns {Array}
 */
function shuffle(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ========== 路由工厂 ==========

/**
 * 创建 /rest 路由。
 * @param {import('./lemon-client.js').LemonClient} lemon
 * @returns {import('express').Router}
 */
export function createRoutes(lemon) {
  const router = express.Router();
  router.use(authMiddleware);

  /** @type {Object<string, Function>} */
  const routes = {};

  /**
   * 注册端点处理器。
   * @param {string} name 端点名
   * @param {Function} handler
   */
  const endpoint = (name, handler) => {
    routes[name] = handler;
  };

  // ========== 内部辅助 ==========

  /**
   * 将 Subsonic songId（trackId）列表转换为 lemon-music trackKeys。
   * @param {string[]} songIds
   * @returns {Promise<string[]>}
   */
  async function songIdsToTrackKeys(songIds) {
    const keys = [];
    for (const sid of songIds || []) {
      try {
        const track = await lemon.getTrack(sid);
        if (track?.filePath) keys.push('local:' + track.filePath);
      } catch {
        /* 跳过不存在的曲目 */
      }
    }
    return keys;
  }

  /**
   * 从歌单 trackKeys 提取文件路径。
   * @param {string[]} trackKeys
   * @returns {string[]}
   */
  function trackKeysToPaths(trackKeys) {
    const out = [];
    for (const key of trackKeys || []) {
      const k = String(key || '');
      if (k.startsWith('local:')) out.push(k.slice(6));
    }
    return out;
  }

  /**
   * 按路径批量解析曲目并映射为 Child（保持传入顺序）。
   * @param {string[]} paths
   * @returns {Promise<Array<object>>}
   */
  async function childrenByPaths(paths) {
    if (!paths.length) return [];
    const res = await lemon.getTracksByPaths(paths);
    const byPath = new Map((res.data || []).map((t) => [String(t.filePath || ''), t]));
    const out = [];
    for (const p of paths) {
      const t = byPath.get(String(p));
      if (t) {
        const child = toChild(t);
        if (child) out.push(child);
      }
    }
    return out;
  }

  /**
   * 取专辑下曲目（按专辑名 + 专辑艺术家匹配，必要时退化为艺术家匹配）。
   * @param {string} artist 专辑艺术家
   * @param {string} album 专辑名
   * @returns {Promise<Array<object>>} lemon-music 曲目数组
   */
  async function fetchAlbumTracks(artist, album) {
    const res = await lemon.getTracks({ album: album || UNKNOWN_ALBUM, limit: 200 });
    let tracks = res.data || [];
    if (artist) {
      const filtered = tracks.filter((t) => {
        const name = String(t.albumArtist || t.artist || '').trim() || UNKNOWN_ARTIST;
        return name === artist;
      });
      if (filtered.length) tracks = filtered;
    }
    return tracks;
  }

  /**
   * 把 fetch Response 的二进制内容转发给客户端（图片/音频）。
   * @param {object} req
   * @param {object} res
   * @param {Response} upstream
   */
  function pipeUpstream(req, res, upstream) {
    res.status(upstream.status);
    for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'etag']) {
      const v = upstream.headers.get(header);
      if (v) res.setHeader(header, v);
    }
    if (req.method === 'HEAD' || !upstream.body) {
      if (upstream.body) {
        upstream.body.cancel().catch(() => {});
      }
      res.end();
      return;
    }
    const stream = Readable.fromWeb(upstream.body);
    stream.on('error', () => {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    });
    res.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.pipe(res);
  }

  // ========== 基础端点 ==========

  endpoint('ping', (req, res) => {
    sendOk(res, req, {});
  });

  endpoint('getLicense', (req, res) => {
    sendOk(res, req, { license: { valid: true } });
  });

  endpoint('getUser', (req, res) => {
    sendOk(res, req, {
      user: {
        username: config.lemonUser,
        email: '',
        scrobblingEnabled: true,
        downloadRole: true,
        streamRole: true,
        jukeboxRole: false,
        shareRole: true,
        videoConversionRole: false,
        settingsRole: true,
        podcastRole: false,
        coverArtRole: true,
        commentRole: true,
        uploadRole: false,
        playlistRole: true,
      },
    });
  });

  // ========== 音乐库浏览 ==========

  endpoint('getMusicFolders', (req, res) => {
    sendOk(res, req, { musicFolders: { musicFolder: [{ id: '1', name: 'Music' }] } });
  });

  endpoint('getIndexes', async (req, res) => {
    const r = await lemon.getArtists({ limit: 200, sort: 'name' });
    const artists = (r.data || []).map(toArtist).filter(Boolean);
    sendOk(res, req, { indexes: { index: groupArtistsByIndex(artists) } });
  });

  endpoint('getArtists', async (req, res) => {
    const r = await lemon.getArtists({ limit: 200, sort: 'name' });
    const artists = (r.data || []).map(toArtist).filter(Boolean);
    sendOk(res, req, {
      artists: {
        ignoredArticles: 'The El La Los Las Le Les',
        index: groupArtistsByIndex(artists),
      },
    });
  });

  endpoint('getAlbumList2', async (req, res) => {
    const params = req.subsonicParams;
    const type = pStr(params, 'type', 'newest');
    const size = Math.min(500, Math.max(1, pInt(params, 'size', 50)));
    const offset = Math.max(0, pInt(params, 'offset', 0));

    let sort = 'recent';
    if (type === 'alphabeticalByName') sort = 'name';
    else if (type === 'alphabeticalByArtist') sort = 'artist';
    else sort = 'recent';

    // 拉足够多的专辑做 offset/size 切片（lemon-music 单页上限 200，翻页最多 5 页）
    const needed = offset + size;
    const collected = [];
    for (let page = 1; page <= 5 && collected.length < needed; page += 1) {
      const r = await lemon.getAlbums({ limit: 200, sort, page });
      const items = r.data || [];
      collected.push(...items);
      if (items.length < 200) break;
    }
    let list = collected;

    if (type === 'random') {
      list = shuffle(list);
    } else if (type === 'starred') {
      const userData = await lemon.getUserData();
      const favIds = new Set((userData.favoriteAlbums || []).map((a) => String(a?.id || '')));
      list = list.filter((a) => favIds.has(encodeAlbumId(a.artist, a.name)) || favIds.has(String(a.id || '')));
    }

    const sliced = list.slice(offset, offset + size);
    sendOk(res, req, { albumList2: { album: sliced.map(toAlbum).filter(Boolean) } });
  });

  endpoint('getAlbum', async (req, res) => {
    const id = pStr(req.subsonicParams, 'id');
    if (!id) {
      return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.');
    }
    const decoded = decodeAlbumId(id);
    if (!decoded) {
      return sendError(res, req, ERR.NOT_FOUND, 'Album not found.');
    }
    const { artist, album } = decoded;
    const tracks = await fetchAlbumTracks(artist, album);
    if (!tracks.length) {
      return sendError(res, req, ERR.NOT_FOUND, 'Album not found.');
    }
    const totalDuration = tracks.reduce((s, t) => s + (Number(t.duration) || 0), 0);
    const first = tracks[0];
    const albumId = encodeAlbumId(artist, album);
    const albumObj = {
      id: albumId,
      name: album || UNKNOWN_ALBUM,
      artist: artist || UNKNOWN_ARTIST,
      artistId: encodeArtistId(artist),
      songCount: tracks.length,
      duration: Math.round(totalDuration),
      created: first.mtime ? new Date(Number(first.mtime)).toISOString() : new Date().toISOString(),
      year: Number.parseInt(String(first.year ?? ''), 10) || undefined,
      genre: String(first.genre || ''),
      coverArt: albumId,
      song: tracks.map((t) => toChild(t, { parentAlbumId: albumId })).filter(Boolean),
    };
    sendOk(res, req, { album: albumObj });
  });

  endpoint('getSong', async (req, res) => {
    const id = pStr(req.subsonicParams, 'id');
    if (!id) {
      return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.');
    }
    const track = await lemon.getTrack(id);
    if (!track) {
      return sendError(res, req, ERR.MISSING_DATA, 'Song not found.');
    }
    sendOk(res, req, { song: toChild(track) });
  });

  // ========== 搜索 ==========

  endpoint('search3', async (req, res) => {
    const params = req.subsonicParams;
    const query = pStr(params, 'query');
    const artistCount = Math.min(100, Math.max(0, pInt(params, 'artistCount', 20)));
    const albumCount = Math.min(100, Math.max(0, pInt(params, 'albumCount', 20)));
    const songCount = Math.min(200, Math.max(0, pInt(params, 'songCount', 20)));

    const result = { artist: [], album: [], song: [] };
    if (query) {
      const [artistsRes, albumsRes, tracksRes] = await Promise.all([
        artistCount > 0 ? lemon.getArtists({ q: query, limit: artistCount, sort: 'name' }) : { data: [] },
        albumCount > 0 ? lemon.getAlbums({ q: query, limit: albumCount, sort: 'name' }) : { data: [] },
        songCount > 0 ? lemon.getTracks({ q: query, limit: songCount }) : { data: [] },
      ]);
      result.artist = (artistsRes.data || []).map(toArtist).filter(Boolean);
      result.album = (albumsRes.data || []).map(toAlbum).filter(Boolean);
      result.song = (tracksRes.data || []).map((t) => toChild(t)).filter(Boolean);
    }
    sendOk(res, req, { searchResult3: result });
  });

  // ========== 播放 ==========

  /**
   * 流式输出音频（支持 Range）：取播放地址后反向代理。
   * @param {object} req
   * @param {object} res
   */
  async function handleStream(req, res) {
    const id = pStr(req.subsonicParams, 'id');
    if (!id) {
      return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.');
    }
    // 大文件串流期间禁止空闲超时
    try {
      req.setTimeout?.(0);
      res.setTimeout?.(0);
    } catch {
      /* ignore */
    }

    let playUrl;
    try {
      playUrl = await lemon.getPlayUrl(id);
    } catch (e) {
      if (e instanceof LemonApiError && e.status === 404) {
        return sendError(res, req, ERR.MISSING_DATA, 'Song not found.');
      }
      throw e;
    }
    const target = playUrl.startsWith('http') ? playUrl : config.lemonHost + playUrl;
    const rangeHeader = String(req.headers.range || '');
    const upstream = await lemon.openStream(target, rangeHeader);
    if (!upstream.ok && upstream.status !== 206) {
      if (upstream.body) {
        upstream.body.cancel().catch(() => {});
      }
      return sendError(res, req, ERR.NOT_FOUND, 'Song not found.');
    }
    pipeUpstream(req, res, upstream);
  }

  endpoint('stream', handleStream);
  endpoint('download', handleStream);

  endpoint('getCoverArt', async (req, res) => {
    const id = pStr(req.subsonicParams, 'id');
    if (!id) {
      return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.');
    }

    let filePath = '';
    if (isAlbumId(id)) {
      const decoded = decodeAlbumId(id);
      if (decoded) {
        const tracks = await fetchAlbumTracks(decoded.artist, decoded.album);
        const withPic = tracks.find((t) => t.hasPicture) || tracks[0];
        filePath = withPic?.filePath || '';
      }
    } else if (isArtistId(id)) {
      const name = decodeArtistId(id);
      if (name) {
        const r = await lemon.getTracks({ artist: name, limit: 50 });
        const tracks = r.data || [];
        const withPic = tracks.find((t) => t.hasPicture) || tracks[0];
        filePath = withPic?.filePath || '';
      }
    } else {
      const track = await lemon.getTrack(id);
      filePath = track?.filePath || '';
    }

    if (!filePath) {
      return sendError(res, req, ERR.NOT_FOUND, 'Cover art not found.');
    }

    let upstream;
    try {
      upstream = await lemon.openCover(filePath);
    } catch (e) {
      if (e instanceof LemonApiError && e.status === 404) {
        return sendError(res, req, ERR.NOT_FOUND, 'Cover art not found.');
      }
      throw e;
    }
    if (!upstream.ok) {
      if (upstream.body) {
        upstream.body.cancel().catch(() => {});
      }
      return sendError(res, req, ERR.NOT_FOUND, 'Cover art not found.');
    }
    if (!res.getHeader('Cache-Control')) {
      res.setHeader('Cache-Control', 'private, max-age=86400');
    }
    pipeUpstream(req, res, upstream);
  });

  // ========== 歌单 ==========

  endpoint('getPlaylists', async (req, res) => {
    const userData = await lemon.getUserData();
    const playlists = (userData.playlists || []).map((pl) => toPlaylistMeta(pl, config.lemonUser)).filter(Boolean);
    sendOk(res, req, { playlists: { playlist: playlists } });
  });

  endpoint('getPlaylist', async (req, res) => {
    const id = pStr(req.subsonicParams, 'id');
    if (!id) {
      return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.');
    }
    const userData = await lemon.getUserData();
    const pl = (userData.playlists || []).find((p) => String(p.id) === id);
    if (!pl) {
      return sendError(res, req, ERR.NOT_FOUND, 'Playlist not found.');
    }
    const paths = trackKeysToPaths(pl.trackKeys);
    const entries = await childrenByPaths(paths);
    const totalDuration = entries.reduce((s, c) => s + (Number(c.duration) || 0), 0);
    const meta = toPlaylistMeta(pl, config.lemonUser);
    sendOk(res, req, {
      playlist: {
        ...meta,
        songCount: entries.length,
        duration: Math.round(totalDuration),
        entry: entries,
      },
    });
  });

  endpoint('createPlaylist', async (req, res) => {
    const params = req.subsonicParams;
    const playlistId = pStr(params, 'playlistId');
    const name = pStr(params, 'name');
    const songIds = pStrArray(params, 'songId');

    // 预检：新建时 name 必填
    const current = await lemon.getUserData();
    const existing = playlistId
      ? (current.playlists || []).find((p) => String(p.id) === playlistId)
      : null;
    if (!existing && !name) {
      return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter name is missing.');
    }

    const trackKeys = await songIdsToTrackKeys(songIds);

    await lemon.mutateUserData((cur) => {
      const playlists = [...(cur.playlists || [])];
      if (playlistId) {
        const idx = playlists.findIndex((p) => String(p.id) === playlistId);
        if (idx >= 0) {
          const updated = { ...playlists[idx] };
          if (name) updated.name = name;
          if (songIds.length) updated.trackKeys = trackKeys;
          playlists[idx] = updated;
          return { playlists };
        }
      }
      const newPl = {
        id: 'pl_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8),
        name: name || 'Playlist',
        createdAt: Date.now(),
        trackKeys,
        trackSnapshots: {},
        coverUrl: '',
        coverMode: 'auto',
        playlistType: 'custom',
        importSource: '',
        importUrl: '',
        lastSyncedAt: 0,
        lastRemoteSyncedAt: 0,
        remoteAutoSync: true,
      };
      return { playlists: [newPl, ...playlists] };
    });
    sendOk(res, req, {});
  });

  endpoint('updatePlaylist', async (req, res) => {
    const params = req.subsonicParams;
    const playlistId = pStr(params, 'playlistId');
    if (!playlistId) {
      return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter playlistId is missing.');
    }
    const name = pStr(params, 'name');
    const songIds = pStrArray(params, 'songId');

    const current = await lemon.getUserData();
    const exists = (current.playlists || []).some((p) => String(p.id) === playlistId);
    if (!exists) {
      return sendError(res, req, ERR.NOT_FOUND, 'Playlist not found.');
    }

    const trackKeys = await songIdsToTrackKeys(songIds);

    await lemon.mutateUserData((cur) => {
      const playlists = [...(cur.playlists || [])];
      const idx = playlists.findIndex((p) => String(p.id) === playlistId);
      if (idx < 0) return null;
      const updated = { ...playlists[idx] };
      if (name) updated.name = name;
      if (songIds.length) updated.trackKeys = trackKeys;
      playlists[idx] = updated;
      return { playlists };
    });
    sendOk(res, req, {});
  });

  endpoint('deletePlaylist', async (req, res) => {
    const id = pStr(req.subsonicParams, 'id');
    if (!id) {
      return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.');
    }
    await lemon.mutateUserData((current) => ({
      playlists: (current.playlists || []).filter((p) => String(p.id) !== id),
    }));
    sendOk(res, req, {});
  });

  // ========== 收藏 ==========

  endpoint('star', async (req, res) => {
    const params = req.subsonicParams;
    const id = pStr(params, 'id');
    const albumId = pStr(params, 'albumId');
    const artistId = pStr(params, 'artistId');

    // 预取曲目信息，收藏条目与 lemon-music favorites 形状保持一致
    let favEntry = null;
    if (id) {
      const track = await lemon.getTrack(id);
      if (track) {
        favEntry = {
          key: 'local:' + String(track.filePath || ''),
          name: String(track.title || ''),
          singer: String(track.artist || ''),
          album: String(track.album || ''),
          localPath: String(track.filePath || ''),
          source: 'local',
          picUrl: '',
          img: '',
          hasPicture: Boolean(track.hasPicture),
          songId: String(track.trackId || id),
          duration: String(track.duration || ''),
          year: String(track.year || ''),
          genre: String(track.genre || ''),
          format: String(track.format || ''),
          savedAt: Date.now(),
        };
      } else {
        favEntry = {
          key: 'sid:' + id,
          name: '',
          singer: '',
          album: '',
          localPath: '',
          source: 'local',
          songId: id,
          savedAt: Date.now(),
        };
      }
    }

    await lemon.mutateUserData((current) => {
      const updates = {};

      if (favEntry) {
        const favorites = [...(current.favorites || [])];
        const already = favorites.some(
          (f) => String(f?.songId || '') === String(favEntry.songId)
            || (favEntry.localPath && String(f?.localPath || '') === favEntry.localPath),
        );
        if (!already) {
          favorites.unshift(favEntry);
          updates.favorites = favorites;
        }
      }

      if (albumId && isAlbumId(albumId)) {
        const favoriteAlbums = [...(current.favoriteAlbums || [])];
        const decoded = decodeAlbumId(albumId);
        if (decoded && !favoriteAlbums.some((a) => String(a?.id) === albumId)) {
          favoriteAlbums.unshift({
            id: albumId,
            name: decoded.album || UNKNOWN_ALBUM,
            artist: decoded.artist || UNKNOWN_ARTIST,
            cover: '',
            trackCount: 0,
            addedAt: Date.now(),
          });
          updates.favoriteAlbums = favoriteAlbums;
        }
      }

      if (artistId && isArtistId(artistId)) {
        const favoriteArtists = [...(current.favoriteArtists || [])];
        const name = decodeArtistId(artistId);
        if (name && !favoriteArtists.some((a) => String(a?.id) === artistId)) {
          favoriteArtists.unshift({
            id: artistId,
            name,
            cover: '',
            trackCount: 0,
            albumCount: 0,
            addedAt: Date.now(),
          });
          updates.favoriteArtists = favoriteArtists;
        }
      }

      return updates;
    });
    sendOk(res, req, {});
  });

  endpoint('unstar', async (req, res) => {
    const params = req.subsonicParams;
    const id = pStr(params, 'id');
    const albumId = pStr(params, 'albumId');
    const artistId = pStr(params, 'artistId');

    await lemon.mutateUserData((current) => {
      const updates = {};
      if (id) {
        updates.favorites = (current.favorites || []).filter(
          (f) => String(f?.songId || '') !== id && String(f?.key || '') !== 'sid:' + id,
        );
      }
      if (albumId) {
        updates.favoriteAlbums = (current.favoriteAlbums || []).filter((a) => String(a?.id) !== albumId);
      }
      if (artistId) {
        updates.favoriteArtists = (current.favoriteArtists || []).filter((a) => String(a?.id) !== artistId);
      }
      return updates;
    });
    sendOk(res, req, {});
  });

  endpoint('getStarred2', async (req, res) => {
    const userData = await lemon.getUserData();
    const favs = userData.favorites || [];

    // 有路径的批量解析；仅有 songId 的逐个回查
    const pathList = [];
    for (const f of favs) {
      const fp = String(f?.localPath || f?.filePath || '').replace(/^local:/, '');
      if (fp) pathList.push(fp);
    }
    const resolvedByPath = new Map();
    if (pathList.length) {
      const r = await lemon.getTracksByPaths(pathList);
      for (const t of r.data || []) resolvedByPath.set(String(t.filePath || ''), t);
    }

    const song = [];
    for (const f of favs) {
      const fp = String(f?.localPath || f?.filePath || '').replace(/^local:/, '');
      if (fp && resolvedByPath.has(fp)) {
        const child = toChild(resolvedByPath.get(fp));
        if (child) song.push(child);
        continue;
      }
      const sid = String(f?.songId || '').replace(/^sid:/, '');
      if (sid) {
        const track = await lemon.getTrack(sid);
        if (track) {
          const child = toChild(track);
          if (child) song.push(child);
        }
      }
    }

    const album = (userData.favoriteAlbums || []).map((a) => ({
      id: String(a?.id || encodeAlbumId(a?.artist, a?.name)),
      name: String(a?.name || ''),
      artist: String(a?.artist || ''),
      artistId: encodeArtistId(a?.artist || ''),
      songCount: Number(a?.trackCount) || 0,
      created: a?.addedAt ? new Date(Number(a.addedAt)).toISOString() : new Date().toISOString(),
      coverArt: String(a?.id || encodeAlbumId(a?.artist, a?.name)),
    }));

    const artist = (userData.favoriteArtists || []).map((a) => {
      const aid = String(a?.id || encodeArtistId(a?.name));
      return {
        id: aid,
        name: String(a?.name || ''),
        albumCount: Number(a?.albumCount) || 0,
        coverArt: aid,
        artistImageUrl: '',
      };
    });

    sendOk(res, req, { starred2: { artist, album, song } });
  });

  // ========== 播放统计 / 其他 ==========

  endpoint('scrobble', (req, res) => {
    // 纯代理无本地统计存储，直接返回成功
    sendOk(res, req, {});
  });

  endpoint('getRandomSongs', async (req, res) => {
    const size = Math.min(500, Math.max(1, pInt(req.subsonicParams, 'size', 50)));
    const all = await lemon.getAllTracks();
    const tracks = all.data || [];
    const picked = shuffle(tracks).slice(0, size);
    sendOk(res, req, { randomSongs: { song: picked.map((t) => toChild(t)).filter(Boolean) } });
  });

  endpoint('getLyrics', async (req, res) => {
    const params = req.subsonicParams;
    const artist = pStr(params, 'artist');
    const title = pStr(params, 'title');
    let lyric = '';
    try {
      const r = await lemon.getLyric({ name: title, singer: artist, source: 'local' });
      lyric = String(r.lyric || r.ylyric || '');
    } catch {
      lyric = '';
    }
    sendOk(res, req, { lyrics: { artist, title, _: lyric } });
  });

  // ========== OpenSubsonic 扩展 ==========

  endpoint('getOpenSubsonicExtensions', (req, res) => {
    // 与 Navidrome 客户端对齐：声明已实现的 OpenSubsonic 扩展。
    // apiKeyAuth 由 /api/auth/login 签发的 token 提供（X-ND-Authorization / ?apiKey=）。
    const extensions = [
      { name: 'formPost', versions: [1] },
    ];
    if (config.navidromeEnabled) {
      extensions.push({ name: 'apiKeyAuth', versions: [1] });
    }
    sendOk(res, req, { openSubsonicExtensions: { extension: extensions } });
  });

  // ========== 扫描 ==========

  /**
   * 把 lemon-music 扫描状态映射为 Subsonic scanStatus。
   * @param {object} st lemon-music /library/scan-status 响应
   * @returns {object}
   */
  function mapScanStatus(st) {
    const scan = st?.scan || {};
    return {
      scanning: Boolean(scan.running),
      count: Number(scan.scanned) || Number(scan.pendingCount) || 0,
    };
  }

  endpoint('getScanStatus', async (req, res) => {
    const st = await lemon.getScanStatus();
    sendOk(res, req, { scanStatus: mapScanStatus(st) });
  });

  endpoint('startScan', async (req, res) => {
    await lemon.startScan();
    const st = await lemon.getScanStatus();
    sendOk(res, req, { scanStatus: mapScanStatus(st) });
  });

  // ========== 注册全部路由（含 .view 后缀变体） ==========

  /**
   * 包装异步处理器：统一异常转 Subsonic 错误响应。
   * @param {Function} handler
   * @returns {Function}
   */
  const wrap = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (e) {
      if (res.headersSent) {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      const message = e instanceof LemonApiError
        ? e.message
        : (e?.message || 'Internal server error.');
      sendError(res, req, ERR.GENERIC, message);
    }
  };

  for (const [name, handler] of Object.entries(routes)) {
    const h = wrap(handler);
    router.get(`/${name}`, h);
    router.get(`/${name}.view`, h);
    router.post(`/${name}`, h);
    router.post(`/${name}.view`, h);
    router.head(`/${name}`, h);
    router.head(`/${name}.view`, h);
  }

  return router;
}
