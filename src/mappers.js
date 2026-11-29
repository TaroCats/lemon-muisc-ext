/**
 * lemon-music 对象 → Subsonic 数据对象映射。
 *
 * ID 约定（本代理自有，稳定可解码）：
 *   - 曲目（Child）:  lemon-music trackId（UUID），直接使用
 *   - 歌手（Artist）: "ar-" + encodeURIComponent(歌手名)
 *   - 专辑（Album）:  "al-" + encodeURIComponent(专辑艺术家) + "::" + encodeURIComponent(专辑名)
 */

/** 音频格式 → MIME 映射 */
const MIME_MAP = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  ape: 'audio/ape',
  wma: 'audio/x-ms-wma',
  dsf: 'audio/x-dsf',
  dff: 'audio/x-dff',
  webm: 'audio/webm',
};

/** 未知专辑/艺术家占位名（与 lemon-music 聚合口径一致） */
export const UNKNOWN_ALBUM = '未知专辑';
export const UNKNOWN_ARTIST = '未知艺术家';

/**
 * 安全的 decodeURIComponent（畸形百分号编码不抛 URIError，返回 null）。
 * @param {string} s
 * @returns {string|null} 解码结果；编码畸形时返回 null
 */
function safeDecode(s) {
  try {
    return decodeURIComponent(String(s || ''));
  } catch {
    return null;
  }
}

/**
 * 生成歌手 ID。
 * @param {string} name 歌手名
 * @returns {string}
 */
export function encodeArtistId(name) {
  return 'ar-' + encodeURIComponent(String(name || ''));
}

/**
 * 解析歌手 ID。
 * @param {string} id
 * @returns {string|null} 歌手名；ID 编码畸形时返回 null
 */
export function decodeArtistId(id) {
  const s = String(id || '');
  return safeDecode(s.startsWith('ar-') ? s.slice(3) : s);
}

/**
 * 生成专辑 ID。
 * @param {string} artist 专辑艺术家
 * @param {string} album 专辑名
 * @returns {string}
 */
export function encodeAlbumId(artist, album) {
  return 'al-' + encodeURIComponent(String(artist || '')) + '::' + encodeURIComponent(String(album || ''));
}

/**
 * 解析专辑 ID（兼容 lemon-music 原始 `artist::album` 格式）。
 * @param {string} id
 * @returns {{ artist: string, album: string }|null} 解析结果；ID 编码畸形时返回 null
 */
export function decodeAlbumId(id) {
  let s = String(id || '');
  if (s.startsWith('al-')) s = s.slice(3);
  const idx = s.indexOf('::');
  if (idx < 0) {
    const artist = safeDecode(s);
    return artist === null ? null : { artist, album: '' };
  }
  const artist = safeDecode(s.slice(0, idx));
  const album = safeDecode(s.slice(idx + 2));
  if (artist === null || album === null) return null;
  return { artist, album };
}

/**
 * 判断 ID 是否为专辑 ID。
 * @param {string} id
 * @returns {boolean}
 */
export function isAlbumId(id) {
  return String(id || '').startsWith('al-');
}

/**
 * 判断 ID 是否为歌手 ID。
 * @param {string} id
 * @returns {boolean}
 */
export function isArtistId(id) {
  return String(id || '').startsWith('ar-');
}

/**
 * 根据格式返回 MIME。
 * @param {string} fmt
 * @returns {string}
 */
export function mimeForFormat(fmt) {
  return MIME_MAP[String(fmt || '').toLowerCase()] || 'audio/mpeg';
}

/**
 * 计算曲目的专辑艺术家（与 lemon-music 专辑聚合口径一致）。
 * @param {object} track
 * @returns {string}
 */
function albumArtistOf(track) {
  return String(track?.albumArtist || track?.artist || '').trim() || UNKNOWN_ARTIST;
}

/**
 * 将 lemon-music 曲目映射为 Subsonic Child。
 * @param {object} track lemon-music 曲目对象
 * @param {object} [opts]
 * @param {string} [opts.parentAlbumId] 父专辑 ID
 * @returns {object|null} Subsonic Child
 */
export function toChild(track, opts = {}) {
  if (!track) return null;
  const id = String(track.trackId || track.id || '');
  const filePath = String(track.filePath || '');
  const fileName = String(track.fileName || basename(filePath));
  const fmt = String(track.format || extOf(fileName) || 'mp3').toLowerCase().replace(/^\./, '');
  const duration = Math.round(Number(track.duration) || 0);
  const size = Number(track.size) || 0;
  const rawBitRate = Number(track.bitRate ?? track.bitrate) || 0;
  const bitRate = rawBitRate > 0
    ? Math.round(rawBitRate > 1000 ? rawBitRate / 1000 : rawBitRate)
    : (duration > 0 && size > 0 ? Math.round((size * 8) / duration / 1000) : 0);
  const created = track.created
    || (track.mtime ? new Date(Number(track.mtime)).toISOString() : new Date().toISOString());
  const parent = opts.parentAlbumId || encodeAlbumId(albumArtistOf(track), track.album || UNKNOWN_ALBUM);

  return {
    id,
    parent,
    isDir: false,
    title: String(track.title || track.parsedTitle || fileName || ''),
    album: String(track.album || ''),
    artist: String(track.artist || ''),
    track: Number.parseInt(String(track.track ?? track.trackNo ?? ''), 10) || undefined,
    year: Number.parseInt(String(track.year ?? ''), 10) || undefined,
    genre: String(track.genre || ''),
    coverArt: id,
    size,
    contentType: mimeForFormat(fmt),
    suffix: fmt,
    duration,
    bitRate,
    path: fileName,
    isVideo: false,
    type: 'music',
    created,
  };
}

/**
 * 将 lemon-music 歌手聚合对象映射为 Subsonic Artist。
 * @param {object} artistData { id?, name, trackCount?, albumCount? }
 * @returns {object|null} Subsonic Artist
 */
export function toArtist(artistData) {
  if (!artistData) return null;
  const name = String(artistData.name || '');
  const id = String(artistData.id || '').startsWith('ar-')
    ? String(artistData.id)
    : encodeArtistId(name);
  return {
    id,
    name,
    albumCount: Number(artistData.albumCount) || 0,
    coverArt: id,
    artistImageUrl: '',
  };
}

/**
 * 将 lemon-music 专辑聚合对象映射为 Subsonic Album。
 * @param {object} albumData { id?, name, artist, trackCount?, latestMtime?, year?, genre? }
 * @returns {object|null} Subsonic Album
 */
export function toAlbum(albumData) {
  if (!albumData) return null;
  const name = String(albumData.name || '');
  const artist = String(albumData.artist || '');
  const id = String(albumData.id || '').startsWith('al-')
    ? String(albumData.id)
    : encodeAlbumId(artist, name);
  const created = albumData.created
    || (albumData.latestMtime
      ? new Date(Number(albumData.latestMtime)).toISOString()
      : new Date().toISOString());
  return {
    id,
    name,
    artist,
    artistId: encodeArtistId(artist),
    songCount: Number(albumData.trackCount ?? albumData.songCount) || 0,
    duration: Math.round(Number(albumData.duration) || 0),
    created,
    year: Number.parseInt(String(albumData.year ?? ''), 10) || undefined,
    genre: String(albumData.genre || ''),
    coverArt: id,
  };
}

/**
 * 将 lemon-music 歌单映射为 Subsonic Playlist（不含 entry）。
 * @param {object} pl lemon-music 歌单
 * @param {string} owner 所有者用户名
 * @returns {object|null} Subsonic Playlist
 */
export function toPlaylistMeta(pl, owner) {
  if (!pl) return null;
  const id = String(pl.id || '');
  const created = pl.createdAt ? new Date(Number(pl.createdAt)).toISOString() : new Date().toISOString();
  return {
    id,
    name: String(pl.name || ''),
    comment: '',
    owner: String(owner || ''),
    public: false,
    songCount: (pl.trackKeys || []).length,
    duration: 0,
    created,
    changed: created,
    coverArt: 'pl-' + id,
  };
}

/**
 * 将歌手列表按首字母分组为 Subsonic index 结构。
 * @param {Array<object>} artists toArtist 映射后的数组
 * @returns {Array<object>} [{ name: 'A', artist: [...] }, ...]
 */
export function groupArtistsByIndex(artists) {
  const groups = new Map();
  for (const a of artists || []) {
    const name = String(a?.name || '').trim();
    if (!name) continue;
    const first = name[0].toUpperCase();
    const key = /[A-Z]/.test(first) ? first : '#';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  const sorted = [...groups.entries()].sort(([a], [b]) => {
    if (a === '#') return 1;
    if (b === '#') return -1;
    return a.localeCompare(b);
  });
  return sorted.map(([name, list]) => ({ name, artist: list }));
}

/**
 * 从文件路径提取扩展名（不含点）。
 * @param {string} p
 * @returns {string}
 */
function extOf(p) {
  const idx = String(p || '').lastIndexOf('.');
  return idx >= 0 ? String(p).slice(idx + 1) : '';
}

/**
 * 从文件路径提取文件名。
 * @param {string} p
 * @returns {string}
 */
function basename(p) {
  const s = String(p || '').replace(/\\/g, '/');
  const idx = s.lastIndexOf('/');
  return idx >= 0 ? s.slice(idx + 1) : s;
}
