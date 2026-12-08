/**
 * lemon-music 对象 → Navidrome 原生 REST API JSON 对象映射。
 *
 * Navidrome 原生 API 使用 camelCase 字段、列表响应统一为
 * `{ data: [...], total, startIndex, endIndex }`。本模块复用
 * mappers.js 的 ID 约定，保证 Subsonic 与 Navidrome 两套前端协议
 * 暴露的是同一套稳定对象 ID。
 */

import {
  encodeArtistId,
  encodeAlbumId,
  mimeForFormat,
} from './mappers.js';

/** 代理在 Navidrome 中暴露的单一用户 ID */
export const USER_ID = 'nd-user-1';

/** 未知值占位 */
const UNKNOWN_ARTIST = '未知艺术家';
const UNKNOWN_ALBUM = '未知专辑';

/**
 * 安全取字符串。
 * @param {*} v
 * @param {string} [def]
 * @returns {string}
 */
function str(v, def = '') {
  return v === null || v === undefined ? def : String(v);
}

/**
 * 安全取整数。
 * @param {*} v
 * @param {number} [def]
 * @returns {number}
 */
function int(v, def = 0) {
  const n = Number.parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) ? n : def;
}

/**
 * 安全取数字（允许小数）。
 * @param {*} v
 * @param {number} [def]
 * @returns {number}
 */
function num(v, def = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

/**
 * ISO 时间戳：优先使用上游字段，缺失时回退 mtime / 当前时间。
 * @param {object} src
 * @returns {string}
 */
function createdAt(src) {
  if (src?.createdAt || src?.created) return str(src.createdAt || src.created);
  if (src?.mtime) return new Date(num(src.mtime)).toISOString();
  return new Date().toISOString();
}

/**
 * 文件路径的扩展名（小写，不含点）。
 * @param {string} p
 * @returns {string}
 */
function suffixOf(p) {
  const s = str(p).replace(/\\/g, '/');
  const i = s.lastIndexOf('.');
  const slash = s.lastIndexOf('/');
  return i > slash ? s.slice(i + 1).toLowerCase() : '';
}

/**
 * 曲目 → Navidrome Song。
 * @param {object} track lemon-music 曲目
 * @returns {object|null}
 */
export function toNavidromeSong(track) {
  if (!track) return null;
  const id = str(track.trackId || track.id);
  const path = str(track.filePath || '');
  const suffix = String(track.format || suffixOf(path) || 'mp3').toLowerCase().replace(/^\./, '');
  const artist = str(track.artist || UNKNOWN_ARTIST);
  const album = str(track.album || UNKNOWN_ALBUM);
  const albumArtist = str(track.albumArtist || artist || UNKNOWN_ARTIST);
  const duration = num(track.duration, 0);
  const size = num(track.size, 0);
  const rawBitRate = num(track.bitRate ?? track.bitrate, 0);
  const bitRate = rawBitRate > 0
    ? Math.round(rawBitRate > 1000 ? rawBitRate / 1000 : rawBitRate)
    : (duration > 0 && size > 0 ? Math.round((size * 8) / duration / 1000) : 0);
  return {
    id,
    title: str(track.title || track.parsedTitle || path.split('/').pop() || id, id),
    album,
    albumId: encodeAlbumId(albumArtist, album),
    artist,
    artistId: encodeArtistId(artist),
    albumArtist,
    albumArtistId: encodeArtistId(albumArtist),
    trackNumber: int(track.track ?? track.trackNo, 0),
    discNumber: int(track.disc ?? track.discNumber, 1),
    year: int(track.year, 0),
    genre: str(track.genre || ''),
    duration,
    bitRate,
    sampleRate: int(track.sampleRate, 0),
    channels: int(track.channels, 2),
    path,
    suffix,
    contentType: mimeForFormat(suffix),
    size,
    coverArtPath: path,
    createdAt: createdAt(track),
    updatedAt: createdAt(track),
    playCount: int(track.playCount, 0),
    rating: int(track.rating, 0),
    starred: Boolean(track.starred),
    comments: str(track.comments || ''),
    lyrics: str(track.lyrics || ''),
  };
}

/**
 * 曲目 → Navidrome Child 精简媒体对象（用于专辑内嵌 song 列表）。
 * @param {object} track
 * @returns {object|null}
 */
export function toNavidromeMediaFile(track) {
  const song = toNavidromeSong(track);
  if (!song) return null;
  return {
    ...song,
    parent: song.albumId,
    isDir: false,
    type: 'music',
    isVideo: false,
  };
}

/**
 * 聚合专辑 → Navidrome Album。
 * @param {object} album
 * @returns {object|null}
 */
export function toNavidromeAlbum(album) {
  if (!album) return null;
  const name = str(album.name || '');
  const artist = str(album.artist || UNKNOWN_ARTIST);
  const id = String(album.id || '').startsWith('al-')
    ? str(album.id)
    : encodeAlbumId(artist, name);
  return {
    id,
    name,
    artist,
    artistId: encodeArtistId(artist),
    albumArtist: artist,
    songCount: int(album.trackCount ?? album.songCount, 0),
    duration: num(album.duration, 0),
    year: int(album.year, 0),
    genre: str(album.genre || ''),
    createdAt: createdAt(album),
    updatedAt: createdAt(album),
    coverArtPath: str(album.coverArtPath || ''),
    playCount: 0,
    rating: 0,
    starred: false,
    minYear: int(album.year, 0),
    maxYear: int(album.year, 0),
  };
}

/**
 * 聚合歌手 → Navidrome Artist。
 * @param {object} artistData
 * @returns {object|null}
 */
export function toNavidromeArtist(artistData) {
  if (!artistData) return null;
  const name = str(artistData.name || '');
  const id = String(artistData.id || '').startsWith('ar-')
    ? str(artistData.id)
    : encodeArtistId(name);
  return {
    id,
    name,
    albumCount: int(artistData.albumCount, 0),
    songCount: int(artistData.songCount ?? artistData.trackCount, 0),
    coverArtPath: str(artistData.coverArtPath || ''),
    createdAt: createdAt(artistData),
    updatedAt: createdAt(artistData),
    starred: false,
    rating: 0,
  };
}

/**
 * 歌单元数据 → Navidrome Playlist。
 * @param {object} pl
 * @returns {object|null}
 */
export function toNavidromePlaylist(pl) {
  if (!pl) return null;
  return {
    id: str(pl.id),
    name: str(pl.name || ''),
    description: str(pl.comment || pl.description || ''),
    owner: USER_ID,
    ownerName: USER_ID,
    isPublic: false,
    songCount: Array.isArray(pl.trackKeys) ? pl.trackKeys.length : int(pl.songCount, 0),
    duration: num(pl.duration, 0),
    createdAt: pl.createdAt ? new Date(num(pl.createdAt)).toISOString() : new Date().toISOString(),
    updatedAt: pl.updatedAt ? new Date(num(pl.updatedAt)).toISOString() : new Date().toISOString(),
  };
}

/**
 * Navidrome 统一列表响应包装。
 * @param {Array} items
 * @param {object} [paging] { startIndex, count }
 * @returns {{ data: Array, total: number, startIndex: number, endIndex: number }}
 */
export function listResponse(items, paging = {}) {
  const list = Array.isArray(items) ? items : [];
  const start = Math.max(0, int(paging.startIndex, 0));
  const count = Math.max(0, int(paging.count, list.length || 100));
  const total = list.length;
  const slice = list.slice(start, count ? start + count : undefined);
  return {
    data: slice,
    total,
    startIndex: start,
    endIndex: total === 0 ? 0 : Math.min(start + Math.max(slice.length, 1), total) - 1,
  };
}
