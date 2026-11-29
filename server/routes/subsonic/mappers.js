/**
 * Subsonic ID 编解码与数据对象映射。
 *
 * ID 约定：
 *   - 曲目（Child）:  library_index.track_id（UUID），直接使用
 *   - 歌手（Artist）: "artist-" + encodeURIComponent(歌手名)
 *   - 专辑（Album）:  "al-" + encodeURIComponent(歌手名) + "::" + encodeURIComponent(专辑名)
 */

import path from 'path'

// ========== ID 编解码 ==========

export function encodeArtistId(name) {
  return 'artist-' + encodeURIComponent(String(name || ''))
}

export function decodeArtistId(id) {
  const s = String(id || '')
  if (s.startsWith('artist-')) return decodeURIComponent(s.slice(7))
  return decodeURIComponent(s)
}

export function encodeAlbumId(artist, album) {
  return 'al-' + encodeURIComponent(String(artist || '')) + '::' + encodeURIComponent(String(album || ''))
}

export function decodeAlbumId(id) {
  const s = String(id || '')
  const raw = s.startsWith('al-') ? s.slice(3) : s
  const idx = raw.indexOf('::')
  if (idx < 0) return { artist: decodeURIComponent(raw), album: '' }
  return {
    artist: decodeURIComponent(raw.slice(0, idx)),
    album: decodeURIComponent(raw.slice(idx + 2)),
  }
}

/** 判断 ID 是否为专辑 ID */
export function isAlbumId(id) {
  return String(id || '').startsWith('al-')
}

/** 判断 ID 是否为歌手 ID */
export function isArtistId(id) {
  return String(id || '').startsWith('artist-')
}

// ========== MIME 映射 ==========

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
}

function mimeForFormat(fmt) {
  return MIME_MAP[String(fmt || '').toLowerCase()] || 'audio/mpeg'
}

// ========== 对象映射 ==========

/**
 * 将曲目对象映射为 Subsonic Child。
 * @param {object} track - 来自 libraryCache 的曲目对象
 * @param {object} [opts]
 * @param {string} [opts.parentAlbumId] - 父专辑 ID
 * @returns {object} Subsonic Child 对象
 */
export function toChild(track, opts = {}) {
  if (!track) return null
  const id = String(track.trackId || track.id || '')
  const fmt = String(track.format || path.extname(track.filePath || track.fileName || '').replace('.', '') || 'mp3').toLowerCase()
  const duration = Math.round(Number(track.duration) || 0)
  const size = Number(track.size) || 0
  // 从文件大小估算码率（kbps）
  const bitRate = track.bitRate || track.bitrate
    ? Math.round(Number(track.bitRate || track.bitrate))
    : (duration > 0 && size > 0 ? Math.round(size * 8 / duration / 1000) : 0)
  const created = track.created
    || (track.mtime ? new Date(track.mtime).toISOString() : new Date().toISOString())
  const parent = opts.parentAlbumId
    || encodeAlbumId(track.artist || track.albumArtist || '', track.album || '')

  return {
    id,
    parent,
    isDir: false,
    title: String(track.title || track.parsedTitle || track.fileName || ''),
    album: String(track.album || ''),
    artist: String(track.artist || ''),
    track: Number.parseInt(track.track || track.trackNo || '', 10) || undefined,
    year: Number.parseInt(track.year, 10) || undefined,
    genre: String(track.genre || ''),
    coverArt: id,
    size,
    contentType: mimeForFormat(fmt),
    suffix: fmt,
    duration,
    bitRate,
    path: String(track.fileName || path.basename(track.filePath || '')),
    isVideo: false,
    type: 'music',
    created,
  }
}

/**
 * 将歌手聚合对象映射为 Subsonic Artist。
 * @param {object} artistData - 来自 queryArtists 的对象
 * @returns {object} Subsonic Artist 对象
 */
export function toArtist(artistData) {
  if (!artistData) return null
  const name = String(artistData.name || '')
  const id = artistData.id && String(artistData.id).startsWith('artist-')
    ? String(artistData.id)
    : encodeArtistId(name)
  return {
    id,
    name,
    albumCount: Number(artistData.albumCount) || 0,
    coverArt: 'ar-' + id,
    artistImageUrl: '',
  }
}

/**
 * 将专辑聚合对象映射为 Subsonic Album。
 * @param {object} albumData - 来自 queryAlbums 的对象
 * @returns {object} Subsonic Album 对象
 */
export function toAlbum(albumData) {
  if (!albumData) return null
  const name = String(albumData.name || '')
  const artist = String(albumData.artist || '')
  const id = albumData.id && String(albumData.id).startsWith('al-')
    ? String(albumData.id)
    : encodeAlbumId(artist, name)
  const created = albumData.created
    || (albumData.latestMtime ? new Date(albumData.latestMtime).toISOString() : new Date().toISOString())
  return {
    id,
    name,
    artist,
    artistId: encodeArtistId(artist),
    songCount: Number(albumData.trackCount || albumData.songCount) || 0,
    duration: Math.round(Number(albumData.duration) || 0),
    created,
    year: Number.parseInt(albumData.year, 10) || undefined,
    genre: String(albumData.genre || ''),
    coverArt: id,
  }
}

/**
 * 将歌手名列表按首字母分组为 Subsonic index 结构。
 * @param {Array<object>} artists - toArtist 映射后的数组
 * @returns {Array<object>} [{ name: 'A', artist: [...] }, ...]
 */
export function groupArtistsByIndex(artists) {
  const groups = new Map()
  for (const a of artists) {
    const name = String(a.name || '').trim()
    if (!name) continue
    // 取首字符，非字母归入 '#'
    const first = name[0].toUpperCase()
    const key = /[A-Z]/.test(first) ? first : '#'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(a)
  }
  // 排序：字母在前按顺序，'#' 在最后
  const sorted = [...groups.entries()].sort(([a], [b]) => {
    if (a === '#') return 1
    if (b === '#') return -1
    return a.localeCompare(b)
  })
  return sorted.map(([name, list]) => ({ name, artist: list }))
}
