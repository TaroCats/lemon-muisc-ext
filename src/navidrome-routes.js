/**
 * Navidrome 原生 REST API 路由。
 *
 * 两套前端协议共用同一个 LemonClient 后端：
 *   - Subsonic / OpenSubsonic → /rest/*（见 routes.js）
 *   - Navidrome 原生 API      → /api/*、/auth/*（本文件）
 *
 * 鉴权：`POST /api/auth/login` 换取 token，之后请求头
 *       `X-ND-Authorization: Bearer <token>`（见 navidrome-auth.js）。
 */

import { Readable } from 'node:stream';
import express from 'express';

import { config } from './config.js';
import { LemonApiError } from './lemon-client.js';
import {
  decodeAlbumId,
  decodeArtistId,
  encodeAlbumId,
  encodeArtistId,
  UNKNOWN_ALBUM,
  UNKNOWN_ARTIST,
} from './mappers.js';
import {
  checkCredentials,
  loginResponse,
  navidromeSession,
  revokeToken,
  tokenFromRequest,
} from './navidrome-auth.js';
import {
  USER_ID,
  listResponse,
  toNavidromeAlbum,
  toNavidromeArtist,
  toNavidromeMediaFile,
  toNavidromePlaylist,
  toNavidromeSong,
} from './navidrome-mappers.js';

// ========== 工具 ==========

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
 * 读取字符串数组参数（重复参数或逗号分隔）。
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
 * Navidrome 分页参数。
 * @param {object} req
 * @returns {{ startIndex: number, count: number }}
 */
function paging(req) {
  const startIndex = Math.max(0, pInt(req.query, 'startIndex', 0));
  const count = Math.min(1000, Math.max(1, pInt(req.query, 'count', pInt(req.query, 'limit', 100))));
  return { startIndex, count };
}

/**
 * Navidrome 风格 JSON 错误。
 * @param {object} res
 * @param {number} status
 * @param {string} message
 * @param {number} [code]
 */
function ndError(res, status, message, code = status) {
  if (res.headersSent) return;
  res.status(status).json({ error: { code, message } });
}

/**
 * 统一异步异常处理。
 * @param {Function} handler
 * @returns {Function}
 */
function wrap(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (e) {
      if (res.headersSent) {
        try { res.destroy(); } catch { /* ignore */ }
        return;
      }
      const status = e instanceof LemonApiError && e.status >= 400 && e.status < 600 ? e.status : 500;
      ndError(res, status, e?.message || 'Internal server error.');
    }
  };
}

/**
 * 当前登录用户的 Navidrome JSON 对象。
 * @returns {object}
 */
function currentUser() {
  return {
    id: USER_ID,
    name: config.lemonUser,
    username: config.lemonUser,
    isAdmin: true,
  };
}

/**
 * 收集全部曲目并按 Navidrome 原生查询参数过滤（代理侧过滤，口径稳定）。
 * @param {import('./lemon-client.js').LemonClient} lemon
 * @param {object} filters
 * @returns {Promise<Array<object>>}
 */
async function collectTracks(lemon, filters) {
  const all = await lemon.getAllTracks();
  let tracks = all.data || [];
  const q = String(filters.q || '').toLowerCase();
  const album = String(filters.album || '');
  const artist = String(filters.artist || '');
  const genre = String(filters.genre || '');
  const year = pInt(filters, 'year', 0);
  if (q) {
    tracks = tracks.filter((t) => [t.title, t.parsedTitle, t.artist, t.albumArtist, t.album]
      .some((v) => String(v || '').toLowerCase().includes(q)));
  }
  if (album) tracks = tracks.filter((t) => String(t.album || UNKNOWN_ALBUM) === album);
  if (artist) {
    tracks = tracks.filter((t) => [t.artist, t.albumArtist]
      .some((v) => String(v || UNKNOWN_ARTIST) === artist));
  }
  if (genre) tracks = tracks.filter((t) => String(t.genre || '') === genre);
  if (year) tracks = tracks.filter((t) => Number.parseInt(String(t.year ?? ''), 10) === year);
  if (filters.starred === 'true' || filters.starred === true) {
    const userData = await lemon.getUserData();
    const keys = new Set((userData.favorites || []).map((f) => String(f?.key || f?.localPath || '')));
    tracks = tracks.filter((t) => keys.has('local:' + String(t.filePath || '')) || keys.has(String(t.filePath || '')));
  }
  return tracks;
}

/**
 * 取专辑下曲目（按专辑名 + 专辑艺术家匹配，必要时退化为艺术家匹配）。
 * @param {import('./lemon-client.js').LemonClient} lemon
 * @param {string} artist
 * @param {string} album
 * @returns {Promise<Array<object>>}
 */
async function fetchAlbumTracks(lemon, artist, album) {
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
 * 收集全部专辑（lemon-music 单页上限 200，最多翻 10 页）。
 * @param {import('./lemon-client.js').LemonClient} lemon
 * @param {object} [filters]
 * @returns {Promise<Array<object>>}
 */
async function collectAlbums(lemon, filters = {}) {
  const out = [];
  for (let page = 1; page <= 10; page += 1) {
    const r = await lemon.getAlbums({ limit: 200, sort: 'recent', page, ...filters });
    const items = r.data || [];
    out.push(...items);
    if (items.length < 200) break;
  }
  return out;
}

/**
 * 收集全部歌手。
 * @param {import('./lemon-client.js').LemonClient} lemon
 * @returns {Promise<Array<object>>}
 */
async function collectArtists(lemon) {
  const out = [];
  for (let page = 1; page <= 10; page += 1) {
    const r = await lemon.getArtists({ limit: 200, sort: 'name', page });
    const items = r.data || [];
    out.push(...items);
    if (items.length < 200) break;
  }
  return out;
}

/**
 * 从歌单 trackKeys 提取文件路径。
 * @param {string[]} trackKeys
 * @returns {string[]}
 */
function trackKeysToPaths(trackKeys) {
  return (trackKeys || [])
    .map((k) => String(k || ''))
    .filter((k) => k.startsWith('local:'))
    .map((k) => k.slice(6));
}

/**
 * 路径批量解析为 Navidrome Song 列表（保持输入顺序）。
 * @param {import('./lemon-client.js').LemonClient} lemon
 * @param {string[]} paths
 * @returns {Promise<Array<object>>}
 */
async function songsByPaths(lemon, paths) {
  if (!paths.length) return [];
  const res = await lemon.getTracksByPaths(paths);
  const byPath = new Map((res.data || []).map((t) => [String(t.filePath || ''), t]));
  const out = [];
  for (const p of paths) {
    const t = byPath.get(String(p));
    const song = toNavidromeSong(t);
    if (song) out.push(song);
  }
  return out;
}

/**
 * 把 Navidrome 接受的曲目 ID 列表换成 lemon-music trackKeys。
 * @param {import('./lemon-client.js').LemonClient} lemon
 * @param {string[]} ids
 * @returns {Promise<string[]>}
 */
async function songIdsToTrackKeys(lemon, ids) {
  const keys = [];
  for (const id of ids || []) {
    try {
      const track = await lemon.getTrack(id);
      if (track?.filePath) keys.push('local:' + track.filePath);
    } catch { /* 跳过不存在的曲目 */ }
  }
  return keys;
}

/**
 * 把上游二进制流转发给客户端。
 * @param {object} req
 * @param {object} res
 * @param {Response} upstream
 */
function pipeUpstream(req, res, upstream) {
  res.status(upstream.status);
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'etag']) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  if (req.method === 'HEAD' || !upstream.body) {
    if (upstream.body) upstream.body.cancel().catch(() => {});
    res.end();
    return;
  }
  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
  res.on('close', () => { if (!stream.destroyed) stream.destroy(); });
  stream.pipe(res);
}

/**
 * 取某首歌的播放地址并反向代理音频流（支持 Range）。
 * @param {import('./lemon-client.js').LemonClient} lemon
 * @param {object} req
 * @param {object} res
 * @param {string} id
 */
async function streamSong(lemon, req, res, id) {
  try {
    req.setTimeout?.(0);
    res.setTimeout?.(0);
  } catch { /* ignore */ }
  let playUrl;
  try {
    playUrl = await lemon.getPlayUrl(id);
  } catch (e) {
    if (e instanceof LemonApiError && e.status === 404) return ndError(res, 404, 'Song not found.');
    throw e;
  }
  const target = playUrl.startsWith('http') ? playUrl : config.lemonHost + playUrl;
  const upstream = await lemon.openStream(target, String(req.headers.range || ''));
  if (!upstream.ok && upstream.status !== 206) {
    if (upstream.body) upstream.body.cancel().catch(() => {});
    return ndError(res, 404, 'Song not found.');
  }
  pipeUpstream(req, res, upstream);
}

/**
 * 解析封面所在的曲目文件路径。
 * @param {import('./lemon-client.js').LemonClient} lemon
 * @param {string} id 曲目 / 专辑 / 歌手 ID
 * @returns {Promise<string>}
 */
async function coverPathOf(lemon, id) {
  if (String(id || '').startsWith('al-')) {
    const decoded = decodeAlbumId(id);
    if (!decoded) return '';
    const tracks = await fetchAlbumTracks(lemon, decoded.artist, decoded.album);
    const withPic = tracks.find((t) => t.hasPicture) || tracks[0];
    return String(withPic?.filePath || '');
  }
  if (String(id || '').startsWith('ar-')) {
    const name = decodeArtistId(id);
    if (!name) return '';
    const r = await lemon.getTracks({ artist: name, limit: 50 });
    const tracks = r.data || [];
    const withPic = tracks.find((t) => t.hasPicture) || tracks[0];
    return String(withPic?.filePath || '');
  }
  const track = await lemon.getTrack(id);
  return String(track?.filePath || '');
}

/**
 * 把 lemon-music 扫描状态映射为 Navidrome 风格状态。
 * @param {object} st
 * @returns {object}
 */
function mapScanStatus(st) {
  const scan = st?.scan || {};
  return {
    scanning: Boolean(scan.running),
    count: Number(scan.scanned) || Number(scan.pendingCount) || 0,
    scanningSince: scan.startedAt || '',
  };
}

// ========== 路由工厂 ==========

/**
 * 创建 /api 路由（Navidrome 原生 API）。
 * @param {import('./lemon-client.js').LemonClient} lemon
 * @returns {import('express').Router}
 */
export function createNavidromeRoutes(lemon) {
  const router = express.Router();
  router.use(express.urlencoded({ extended: true }));
  router.use(express.json({ limit: '5mb' }));

  // ---- 无需 token 的登录端点 ----
  const login = wrap((req, res) => {
    const username = pStr(req.body, 'username');
    const password = pStr(req.body, 'password');
    if (!checkCredentials(username, password)) {
      return ndError(res, 401, 'Invalid username or password.');
    }
    res.json(loginResponse(username));
  });
  router.post('/auth/login', login);
  router.post('/auth/', login);

  // ---- 以下端点均需 X-ND-Authorization ----
  router.use((req, res, next) => {
    if (!config.navidromeEnabled) return ndError(res, 404, 'Navidrome API is disabled.');
    const session = navidromeSession(req);
    if (!session) return ndError(res, 401, 'Missing or invalid Navidrome token.');
    req.navidromeUser = session.username;
    next();
  });

  const logout = wrap((req, res) => {
    revokeToken(tokenFromRequest(req));
    res.json({ ok: true });
  });
  router.post('/auth/logout', logout);

  // ---- 用户 ----
  router.get('/auth/', wrap((req, res) => res.json(currentUser())));

  router.get('/user', wrap((req, res) => {
    res.json(listResponse([currentUser()], paging(req)));
  }));

  router.get('/user/:id', wrap((req, res) => {
    if (req.params.id !== USER_ID && req.params.id !== config.lemonUser) {
      return ndError(res, 404, 'User not found.');
    }
    res.json(currentUser());
  }));

  // ---- 曲目 ----
  router.get('/song', wrap(async (req, res) => {
    const tracks = await collectTracks(lemon, {
      q: pStr(req.query, 'q'),
      album: pStr(req.query, 'album'),
      artist: pStr(req.query, 'artist'),
      genre: pStr(req.query, 'genre'),
      year: pInt(req.query, 'year', 0),
      starred: pStr(req.query, 'starred'),
    });
    const sort = pStr(req.query, 'sort', 'title');
    const songs = tracks.map(toNavidromeSong).filter(Boolean);
    if (sort === 'title') songs.sort((a, b) => a.title.localeCompare(b.title));
    else if (sort === 'artist') songs.sort((a, b) => a.artist.localeCompare(b.artist));
    else if (sort === 'year') songs.sort((a, b) => b.year - a.year);
    res.json(listResponse(songs, paging(req)));
  }));

  router.get('/song/:id', wrap(async (req, res) => {
    const track = await lemon.getTrack(req.params.id);
    if (!track) return ndError(res, 404, 'Song not found.');
    res.json(toNavidromeSong(track));
  }));

  router.get('/song/:id/stream', wrap((req, res) => streamSong(lemon, req, res, req.params.id)));
  router.head('/song/:id/stream', wrap((req, res) => streamSong(lemon, req, res, req.params.id)));
  router.get('/stream/:id', wrap((req, res) => streamSong(lemon, req, res, req.params.id)));
  router.head('/stream/:id', wrap((req, res) => streamSong(lemon, req, res, req.params.id)));

  router.get('/song/:id/cover', wrap(async (req, res) => {
    const filePath = await coverPathOf(lemon, req.params.id);
    if (!filePath) return ndError(res, 404, 'Cover art not found.');
    let upstream;
    try {
      upstream = await lemon.openCover(filePath);
    } catch (e) {
      if (e instanceof LemonApiError && e.status === 404) return ndError(res, 404, 'Cover art not found.');
      throw e;
    }
    if (!upstream.ok) {
      if (upstream.body) upstream.body.cancel().catch(() => {});
      return ndError(res, 404, 'Cover art not found.');
    }
    if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'private, max-age=86400');
    pipeUpstream(req, res, upstream);
  }));

  // ---- 专辑 ----
  router.get('/album', wrap(async (req, res) => {
    const albums = await collectAlbums(lemon);
    const q = pStr(req.query, 'q', pStr(req.query, 'name'));
    let items = albums.map(toNavidromeAlbum).filter(Boolean);
    if (q) items = items.filter((a) => a.name.toLowerCase().includes(q.toLowerCase()) || a.artist.toLowerCase().includes(q.toLowerCase()));
    res.json(listResponse(items, paging(req)));
  }));

  router.get('/album/:id', wrap(async (req, res) => {
    const decoded = decodeAlbumId(req.params.id);
    if (!decoded) return ndError(res, 404, 'Album not found.');
    const tracks = await fetchAlbumTracks(lemon, decoded.artist, decoded.album);
    if (!tracks.length) return ndError(res, 404, 'Album not found.');
    const album = toNavidromeAlbum({
      id: req.params.id,
      name: decoded.album || UNKNOWN_ALBUM,
      artist: decoded.artist || UNKNOWN_ARTIST,
      trackCount: tracks.length,
      duration: tracks.reduce((s, t) => s + (Number(t.duration) || 0), 0),
      year: tracks.find((t) => Number(t.year))?.year,
      genre: tracks.find((t) => t.genre)?.genre,
      created: tracks[0]?.mtime,
    });
    album.songs = tracks.map(toNavidromeMediaFile).filter(Boolean);
    res.json(album);
  }));

  router.get('/album/:id/cover', wrap(async (req, res) => {
    const filePath = await coverPathOf(lemon, req.params.id);
    if (!filePath) return ndError(res, 404, 'Cover art not found.');
    let upstream;
    try {
      upstream = await lemon.openCover(filePath);
    } catch (e) {
      if (e instanceof LemonApiError && e.status === 404) return ndError(res, 404, 'Cover art not found.');
      throw e;
    }
    if (!upstream.ok) {
      if (upstream.body) upstream.body.cancel().catch(() => {});
      return ndError(res, 404, 'Cover art not found.');
    }
    if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'private, max-age=86400');
    pipeUpstream(req, res, upstream);
  }));

  // ---- 歌手 ----
  router.get('/artist', wrap(async (req, res) => {
    const artists = await collectArtists(lemon);
    const q = pStr(req.query, 'q', pStr(req.query, 'name'));
    let items = artists.map(toNavidromeArtist).filter(Boolean);
    if (q) items = items.filter((a) => a.name.toLowerCase().includes(q.toLowerCase()));
    res.json(listResponse(items, paging(req)));
  }));

  router.get('/artist/:id', wrap(async (req, res) => {
    const name = decodeArtistId(req.params.id);
    if (!name) return ndError(res, 404, 'Artist not found.');
    const [artistRes, albumsRes] = await Promise.all([
      lemon.getArtists({ q: name, limit: 50 }),
      lemon.getAlbums({ artist: name, limit: 200 }),
    ]);
    const artistData = (artistRes.data || []).find((a) => String(a.name) === name) || { name };
    const artist = toNavidromeArtist(artistData);
    artist.albums = (albumsRes.data || []).map(toNavidromeAlbum).filter(Boolean);
    artist.songs = (await collectTracks(lemon, { artist: name })).map(toNavidromeSong).filter(Boolean);
    res.json(artist);
  }));

  // ---- 流派 ----
  router.get('/genre', wrap(async (req, res) => {
    const tracks = await collectTracks(lemon, {});
    const genres = new Map();
    for (const t of tracks) {
      const name = String(t.genre || '').trim();
      if (!name) continue;
      const g = genres.get(name) || { id: name, name, songCount: 0, albumCount: new Set() };
      g.songCount += 1;
      g.albumCount.add(String(t.album || UNKNOWN_ALBUM));
      genres.set(name, g);
    }
    const items = [...genres.values()].map((g) => ({
      id: g.id, name: g.name, songCount: g.songCount, albumCount: g.albumCount.size,
    })).sort((a, b) => a.name.localeCompare(b.name));
    res.json(listResponse(items, paging(req)));
  }));

  // ---- 歌单 ----
  router.get('/playlist', wrap(async (req, res) => {
    const userData = await lemon.getUserData();
    const items = (userData.playlists || []).map(toNavidromePlaylist).filter(Boolean);
    res.json(listResponse(items, paging(req)));
  }));

  router.get('/playlist/:id', wrap(async (req, res) => {
    const userData = await lemon.getUserData();
    const pl = (userData.playlists || []).find((p) => String(p.id) === req.params.id);
    if (!pl) return ndError(res, 404, 'Playlist not found.');
    const playlist = toNavidromePlaylist(pl);
    playlist.songs = await songsByPaths(lemon, trackKeysToPaths(pl.trackKeys));
    playlist.songCount = playlist.songs.length;
    playlist.duration = playlist.songs.reduce((s, song) => s + (Number(song.duration) || 0), 0);
    res.json(playlist);
  }));

  router.post('/playlist', wrap(async (req, res) => {
    const name = pStr(req.body, 'name');
    if (!name) return ndError(res, 400, 'Required parameter name is missing.');
    const ids = pStrArray(req.body, 'ids');
    const trackKeys = await songIdsToTrackKeys(lemon, ids.length ? ids : pStrArray(req.body, 'songIds'));
    let created;
    await lemon.mutateUserData((cur) => {
      const pl = {
        id: 'pl_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8),
        name,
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
      created = pl;
      return { playlists: [pl, ...(cur.playlists || [])] };
    });
    res.status(201).json(toNavidromePlaylist(created));
  }));

  router.put('/playlist/:id', wrap(async (req, res) => {
    const id = req.params.id;
    const name = pStr(req.body, 'name');
    const ids = pStrArray(req.body, 'ids');
    const songIds = ids.length ? ids : pStrArray(req.body, 'songIds');
    const current = await lemon.getUserData();
    if (!(current.playlists || []).some((p) => String(p.id) === id)) {
      return ndError(res, 404, 'Playlist not found.');
    }
    const trackKeys = songIds.length ? await songIdsToTrackKeys(lemon, songIds) : null;
    let updated;
    await lemon.mutateUserData((cur) => {
      const playlists = [...(cur.playlists || [])];
      const idx = playlists.findIndex((p) => String(p.id) === id);
      if (idx < 0) return null;
      const pl = { ...playlists[idx] };
      if (name) pl.name = name;
      if (trackKeys) pl.trackKeys = trackKeys;
      playlists[idx] = pl;
      updated = pl;
      return { playlists };
    });
    res.json(toNavidromePlaylist(updated));
  }));

  router.delete('/playlist/:id', wrap(async (req, res) => {
    await lemon.mutateUserData((cur) => ({
      playlists: (cur.playlists || []).filter((p) => String(p.id) !== req.params.id),
    }));
    res.json({ ok: true });
  }));

  // ---- 收藏（Navidrome 原生用 /api/song/:id 的 starred 字段；这里提供兼容端点） ----
  router.post('/song/:id/star', wrap(async (req, res) => {
    const track = await lemon.getTrack(req.params.id);
    if (!track) return ndError(res, 404, 'Song not found.');
    await lemon.mutateUserData((cur) => {
      const favorites = [...(cur.favorites || [])];
      const key = 'local:' + String(track.filePath || '');
      if (!favorites.some((f) => String(f?.key || '') === key)) {
        favorites.unshift({
          key,
          name: String(track.title || ''),
          singer: String(track.artist || ''),
          album: String(track.album || ''),
          localPath: String(track.filePath || ''),
          source: 'local',
          songId: String(track.trackId || req.params.id),
          savedAt: Date.now(),
        });
      }
      return { favorites };
    });
    res.json({ ok: true });
  }));

  router.delete('/song/:id/star', wrap(async (req, res) => {
    const track = await lemon.getTrack(req.params.id);
    const key = track ? 'local:' + String(track.filePath || '') : '';
    await lemon.mutateUserData((cur) => ({
      favorites: (cur.favorites || []).filter((f) => String(f?.key || '') !== key && String(f?.songId || '') !== req.params.id),
    }));
    res.json({ ok: true });
  }));

  // ---- 搜索 ----
  router.get('/search', wrap(async (req, res) => {
    const q = pStr(req.query, 'q');
    if (!q) return res.json({ data: { songs: [], albums: [], artists: [] }, total: 0 });
    const [tracks, albumsRes, artistsRes] = await Promise.all([
      collectTracks(lemon, { q }),
      lemon.getAlbums({ q, limit: 100 }),
      lemon.getArtists({ q, limit: 100 }),
    ]);
    const songs = tracks.map(toNavidromeSong).filter(Boolean);
    const albums = (albumsRes.data || []).map(toNavidromeAlbum).filter(Boolean);
    const artists = (artistsRes.data || []).map(toNavidromeArtist).filter(Boolean);
    res.json({ data: { songs, albums, artists }, total: songs.length + albums.length + artists.length });
  }));

  // ---- 扫描 / 配置 / 统计 ----
  router.get('/scan-status', wrap(async (req, res) => {
    res.json(mapScanStatus(await lemon.getScanStatus()));
  }));

  router.post('/scan', wrap(async (req, res) => {
    await lemon.startScan();
    res.json(mapScanStatus(await lemon.getScanStatus()));
  }));

  router.get('/config', wrap((req, res) => {
    res.json({
      id: config.navidromeServerId,
      name: config.navidromeServerId,
      version: '1.1.0',
      maxSongCount: 0,
    });
  }));

  router.get('/insights', wrap(async (req, res) => {
    const [tracks, albums, artists] = await Promise.all([
      lemon.getAllTracks(),
      collectAlbums(lemon),
      collectArtists(lemon),
    ]);
    res.json({
      songCount: (tracks.data || []).length,
      albumCount: albums.length,
      artistCount: artists.length,
      userCount: 1,
    });
  }));

  return router;
}

/**
 * 创建根路径 /auth 路由（Navidrome 原生登录端点也可写作 /auth/）。
 * @param {import('./lemon-client.js').LemonClient} lemon
 * @returns {import('express').Router}
 */
export function createNavidromeAuthRoutes(lemon) {
  const router = express.Router();
  router.use(express.json({ limit: '5mb' }));
  router.use(express.urlencoded({ extended: true }));

  const login = wrap((req, res) => {
    const username = pStr(req.body, 'username');
    const password = pStr(req.body, 'password');
    if (!checkCredentials(username, password)) {
      return ndError(res, 401, 'Invalid username or password.');
    }
    res.json(loginResponse(username));
  });
  router.post('/', login);
  router.post('/login', login);
  router.post('/logout', wrap((req, res) => {
    revokeToken(tokenFromRequest(req));
    res.json({ ok: true });
  }));
  return router;
}
