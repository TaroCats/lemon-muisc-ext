/**
 * Subsonic API 路由 — 挂载于 /rest/*
 * 兼容 Subsonic 1.16.1 协议 + OpenSubsonic 扩展。
 * 所有 .view 端点同时支持有无 .view 两种写法。
 */
import { Router } from 'express'
import express from 'express'
import fs from 'fs'
import path from 'path'

import { sendOk, sendError, ERR } from './respond.js'
import { subsonicAuth } from './auth.js'
import {
  encodeArtistId, decodeArtistId, encodeAlbumId, decodeAlbumId,
  isAlbumId,
  toChild, toArtist, toAlbum, groupArtistsByIndex,
} from './mappers.js'

import {
  queryCachedTracks, getTrackById, getAllCachedTracks, queryArtists, queryAlbums,
  resolvePathByTrackId,
} from '../../utils/libraryCache.js'
import {
  getMusicPathsForUser, getUserAccessibleRoots,
  isAllowedMediaPath, mapToContainerPath,
} from '../../utils/filePaths.js'
import {
  getLibraryUserData, setLibraryUserData,
} from '../../utils/libraryUserData.js'
import { getLibraryScanStatus, startLibraryScanJob } from '../../utils/libraryScanJob.js'
import { parseByteRange } from '../../utils/range.js'
import { readMeta } from '../../meta.js'
import { getDB } from '../../db.js'

export const subsonicRouter = Router()

// 解析 urlencoded POST body（部分客户端用 POST 提交表单）
subsonicRouter.use(express.urlencoded({ extended: true, limit: '5mb' }))
subsonicRouter.use(subsonicAuth)

// ========== 工具函数 ==========

/** 从参数中获取字符串 */
function pStr(params, key, def = '') {
  const v = params[key]
  if (v === undefined || v === null) return def
  return String(Array.isArray(v) ? v[0] : v)
}

/** 从参数中获取整数 */
function pInt(params, key, def = 0) {
  const n = Number.parseInt(pStr(params, key, ''), 10)
  return Number.isFinite(n) ? n : def
}

/** 从参数中获取字符串数组（多个同名参数或逗号分隔） */
function pStrArray(params, key) {
  const v = params[key]
  if (v === undefined || v === null) return []
  if (Array.isArray(v)) return v.map(String)
  return String(v).split(',').map((s) => s.trim()).filter(Boolean)
}

/** 从参数中获取布尔值 */
function pBool(params, key, def = false) {
  const v = pStr(params, key, '').toLowerCase()
  if (v === 'true' || v === '1') return true
  if (v === 'false' || v === '0') return false
  return def
}

/** 确保 req.subsonicUser 存在（鉴权已通过） */
function requireUser(req, res) {
  if (!req.subsonicUser) {
    sendError(res, req, ERR.BAD_AUTH, 'Not authenticated.')
    return null
  }
  return req.subsonicUser
}

/** 获取用户可见的音乐目录 */
function userDirs(userId) {
  return getUserAccessibleRoots(userId)
}

/** 将内部曲目对象列表映射为 Subsonic Child 数组 */
function mapChildren(tracks, opts = {}) {
  return tracks.map((t) => toChild(t, opts)).filter(Boolean)
}

// ========== 路由注册工具 ==========

const routes = {}

function endpoint(name, handler) {
  routes[name] = handler
}

// ========== 基础端点 ==========

endpoint('ping', (req, res) => {
  sendOk(res, req, {})
})

endpoint('getLicense', (req, res) => {
  sendOk(res, req, { license: { valid: true } })
})

// ========== 音乐库浏览 ==========

endpoint('getMusicFolders', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const dirs = getMusicPathsForUser(user.id)
  const folders = dirs.map((d, i) => ({ id: String(i + 1), name: path.basename(d) || d }))
  if (!folders.length) folders.push({ id: '1', name: 'Music' })
  sendOk(res, req, { musicFolders: { musicFolder: folders } })
})

endpoint('getIndexes', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const dirs = userDirs(user.id)
  const { items } = queryArtists({ dirs, limit: 10000, sort: 'name' })
  const artists = items.map(toArtist)
  const indexes = groupArtistsByIndex(artists)
  sendOk(res, req, { indexes: { index: indexes } })
})

endpoint('getArtists', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const dirs = userDirs(user.id)
  const { items, total } = queryArtists({ dirs, limit: 10000, sort: 'name' })
  const artists = items.map(toArtist)
  const indexes = groupArtistsByIndex(artists)
  sendOk(res, req, {
    artists: {
      ignoredArticles: 'The El La Los Las Le Les',
      index: indexes,
    },
  })
})

endpoint('getAlbumList2', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const dirs = userDirs(user.id)
  const type = pStr(req.subsonicParams, 'type', 'newest')
  const size = Math.min(500, Math.max(1, pInt(req.subsonicParams, 'size', 50)))
  const offset = Math.max(0, pInt(req.subsonicParams, 'offset', 0))

  let sort = 'recent'
  switch (type) {
    case 'alphabeticalByName': sort = 'name'; break
    case 'alphabeticalByArtist': sort = 'artist'; break
    case 'newest':
    case 'recent':
    default: sort = 'recent'; break
    case 'random': sort = 'recent'; break
    case 'frequent':
    case 'starred':
    case 'highest': sort = 'recent'; break
  }

  // 需要足够多的专辑来做 offset/size 切片
  const fetchLimit = Math.min(2000, offset + size)
  const { items } = queryAlbums({ dirs, limit: fetchLimit, sort })

  let list = items
  if (type === 'random') {
    // Fisher-Yates 洗牌
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[list[i], list[j]] = [list[j], list[i]]
    }
  } else if (type === 'starred') {
    const userData = getLibraryUserData(user.id)
    const favIds = new Set((userData.favoriteAlbums || []).map((a) => String(a?.id || '')))
    list = list.filter((a) => favIds.has(encodeAlbumId(a.artist, a.name)) || favIds.has(a.id))
  } else if (type === 'frequent') {
    // 按播放统计排序（有播放记录的优先）
    const userData = getLibraryUserData(user.id)
    const playMap = new Map()
    for (const s of userData.playStats || []) {
      const key = String(s?.key || '')
      if (key) playMap.set(key, Number(s.count) || 0)
    }
    // 简化：保持 recent 排序
  }

  const sliced = list.slice(offset, offset + size)
  const albums = sliced.map(toAlbum)
  sendOk(res, req, { albumList2: { album: albums } })
})

endpoint('getAlbum', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const id = pStr(req.subsonicParams, 'id')
  if (!id) return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.')

  let artist, albumName
  if (isAlbumId(id)) {
    const decoded = decodeAlbumId(id)
    artist = decoded.artist
    albumName = decoded.album
  } else {
    // 兼容 queryAlbums 的原始 ID 格式
    const decoded = decodeAlbumId(id)
    artist = decoded.artist
    albumName = decoded.album
  }

  const dirs = userDirs(user.id)
  // 查询该专辑下的所有曲目
  const { items: tracks } = queryCachedTracks({
    dirs, limit: 200, album: albumName, albumArtist: artist,
  })
  // 若 albumArtist 查不到，再用 artist 试
  let finalTracks = tracks
  if (!finalTracks.length && artist) {
    const r2 = queryCachedTracks({ dirs, limit: 200, album: albumName, artist })
    finalTracks = r2.items
  }

  if (!finalTracks.length) {
    return sendError(res, req, ERR.NOT_FOUND, 'Album not found.')
  }

  const totalDuration = finalTracks.reduce((s, t) => s + (Number(t.duration) || 0), 0)
  const first = finalTracks[0]
  const albumObj = {
    id: encodeAlbumId(artist, albumName),
    name: albumName,
    artist,
    artistId: encodeArtistId(artist),
    songCount: finalTracks.length,
    duration: Math.round(totalDuration),
    created: first.mtime ? new Date(first.mtime).toISOString() : new Date().toISOString(),
    year: Number.parseInt(first.year, 10) || undefined,
    genre: first.genre || '',
    coverArt: encodeAlbumId(artist, albumName),
    song: mapChildren(finalTracks, { parentAlbumId: encodeAlbumId(artist, albumName) }),
  }
  sendOk(res, req, { album: albumObj })
})

endpoint('getSong', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const id = pStr(req.subsonicParams, 'id')
  if (!id) return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.')

  const dirs = userDirs(user.id)
  const track = getTrackById(id, dirs)
  if (!track) return sendError(res, req, ERR.MISSING_DATA, 'Song not found.')

  sendOk(res, req, { song: toChild(track) })
})

// ========== 搜索 ==========

endpoint('search3', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const query = pStr(req.subsonicParams, 'query')
  const artistCount = Math.min(100, Math.max(0, pInt(req.subsonicParams, 'artistCount', 20)))
  const albumCount = Math.min(100, Math.max(0, pInt(req.subsonicParams, 'albumCount', 20)))
  const songCount = Math.min(200, Math.max(0, pInt(req.subsonicParams, 'songCount', 20)))

  const dirs = userDirs(user.id)
  const result = { artist: [], album: [], song: [] }

  if (query) {
    if (artistCount > 0) {
      const { items } = queryArtists({ dirs, q: query, limit: artistCount, sort: 'name' })
      result.artist = items.map(toArtist)
    }
    if (albumCount > 0) {
      const { items } = queryAlbums({ dirs, q: query, limit: albumCount, sort: 'name' })
      result.album = items.map(toAlbum)
    }
    if (songCount > 0) {
      const { items } = queryCachedTracks({ dirs, q: query, limit: songCount, page: 1 })
      result.song = mapChildren(items)
    }
  }

  sendOk(res, req, { searchResult3: result })
})

// ========== 播放 ==========

/** 音频 MIME 映射 */
const AUDIO_MIME = {
  '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.m4a': 'audio/mp4',
  '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg',
  '.opus': 'audio/ogg', '.wav': 'audio/wav', '.ape': 'audio/ape',
  '.wma': 'audio/x-ms-wma', '.dsf': 'audio/x-dsf', '.dff': 'audio/x-dff',
  '.webm': 'audio/webm',
}

/** 流式输出本地文件（支持 Range） */
function streamLocalFile(req, res, filePath, mime) {
  let resolved = path.resolve(mapToContainerPath(filePath) || filePath)
  if (!fs.existsSync(resolved)) resolved = path.resolve(filePath)
  if (!fs.existsSync(resolved)) {
    return sendError(res, req, ERR.NOT_FOUND, 'File not found.')
  }
  const stat = fs.statSync(resolved)
  const total = stat.size
  const range = req.headers.range

  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Content-Type', mime)
  res.setHeader('Cache-Control', 'private, max-age=3600')

  if (req.method === 'HEAD') {
    res.setHeader('Content-Length', total)
    return res.status(200).end()
  }

  if (range) {
    const parsed = parseByteRange(range, total)
    if (!parsed) {
      res.setHeader('Content-Range', `bytes */${total}`)
      return res.status(416).end()
    }
    const { start, end } = parsed
    res.status(206)
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`)
    res.setHeader('Content-Length', end - start + 1)
    const stream = fs.createReadStream(resolved, { start, end, highWaterMark: 256 * 1024 })
    stream.on('error', () => { try { res.destroy() } catch {} })
    res.on('close', () => { if (!stream.destroyed) stream.destroy() })
    stream.pipe(res)
    return
  }

  res.setHeader('Content-Length', total)
  const stream = fs.createReadStream(resolved, { highWaterMark: 256 * 1024 })
  stream.on('error', () => { try { res.destroy() } catch {} })
  res.on('close', () => { if (!stream.destroyed) stream.destroy() })
  stream.pipe(res)
}

function handleStream(req, res) {
  const user = requireUser(req, res)
  if (!user) return
  const id = pStr(req.subsonicParams, 'id')
  if (!id) return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.')

  const dirs = userDirs(user.id)
  const track = getTrackById(id, dirs)
  if (!track) return sendError(res, req, ERR.MISSING_DATA, 'Song not found.')

  const filePath = resolvePathByTrackId(id)
  if (!filePath) return sendError(res, req, ERR.MISSING_DATA, 'File not found.')

  if (!isAllowedMediaPath(filePath, { userId: user.id, allowMissing: true })) {
    return sendError(res, req, ERR.NOT_AUTHORIZED, 'Access denied.')
  }

  const ext = path.extname(filePath).toLowerCase()
  const mime = AUDIO_MIME[ext] || 'application/octet-stream'
  streamLocalFile(req, res, filePath, mime)
}

endpoint('stream', handleStream)
endpoint('download', handleStream)

endpoint('getCoverArt', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const id = pStr(req.subsonicParams, 'id')
  if (!id) return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.')

  const dirs = userDirs(user.id)
  const track = getTrackById(id, dirs)
  if (!track) return sendError(res, req, ERR.NOT_FOUND, 'Cover art not found.')

  const filePath = resolvePathByTrackId(id)
  if (!filePath) return sendError(res, req, ERR.NOT_FOUND, 'Cover art not found.')

  // 读取内嵌封面
  readMeta(filePath).then((meta) => {
    const picData = meta?.pictureBase64 || ''
    if (!picData) {
      return sendError(res, req, ERR.NOT_FOUND, 'Cover art not found.')
    }
    // pictureBase64 格式: data:image/xxx;base64,.... 或纯 base64
    let buf
    let mime = meta.pictureMime || 'image/jpeg'
    if (picData.startsWith('data:')) {
      const commaIdx = picData.indexOf(',')
      const header = picData.slice(0, commaIdx)
      const b64 = picData.slice(commaIdx + 1)
      const mimeMatch = /data:([^;]+)/.exec(header)
      if (mimeMatch) mime = mimeMatch[1]
      buf = Buffer.from(b64, 'base64')
    } else {
      buf = Buffer.from(picData, 'base64')
    }
    if (!buf.length) {
      return sendError(res, req, ERR.NOT_FOUND, 'Cover art not found.')
    }
    res.setHeader('Content-Type', mime)
    res.setHeader('Cache-Control', 'private, max-age=86400')
    res.send(buf)
  }).catch(() => {
    if (!res.headersSent) sendError(res, req, ERR.NOT_FOUND, 'Cover art not found.')
  })
})

// ========== 歌单 ==========

function resolveTrackIdByPath(filePath) {
  try {
    const db = getDB()
    if (!db) return ''
    const row = db.prepare('SELECT track_id FROM library_index WHERE file_path = ?').get(filePath)
    return row?.track_id || ''
  } catch {
    return ''
  }
}

/** 从歌单 trackKeys 提取文件路径 */
function trackKeysToFilePaths(trackKeys) {
  const out = []
  for (const key of trackKeys || []) {
    const k = String(key || '')
    if (k.startsWith('local:')) out.push(k.slice(6))
  }
  return out
}

endpoint('getPlaylists', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const userData = getLibraryUserData(user.id)
  const playlists = (userData.playlists || []).map((pl) => ({
    id: String(pl.id || ''),
    name: String(pl.name || ''),
    comment: '',
    owner: user.username,
    public: false,
    songCount: (pl.trackKeys || []).length,
    duration: 0,
    created: pl.createdAt ? new Date(pl.createdAt).toISOString() : new Date().toISOString(),
    changed: pl.createdAt ? new Date(pl.createdAt).toISOString() : new Date().toISOString(),
    coverArt: 'pl-' + String(pl.id || ''),
  }))
  sendOk(res, req, { playlists: { playlist: playlists } })
})

endpoint('getPlaylist', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const id = pStr(req.subsonicParams, 'id')
  if (!id) return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.')

  const userData = getLibraryUserData(user.id)
  const pl = (userData.playlists || []).find((p) => String(p.id) === id)
  if (!pl) return sendError(res, req, ERR.NOT_FOUND, 'Playlist not found.')

  const dirs = userDirs(user.id)
  // 将 trackKeys 中的文件路径解析为 trackId 再取曲目
  const filePaths = trackKeysToFilePaths(pl.trackKeys)
  const tracks = []
  for (const fp of filePaths) {
    const trackId = resolveTrackIdByPath(fp)
    if (trackId) {
      const t = getTrackById(trackId, dirs)
      if (t) tracks.push(t)
    }
  }

  const totalDuration = tracks.reduce((s, t) => s + (Number(t.duration) || 0), 0)
  sendOk(res, req, {
    playlist: {
      id: String(pl.id),
      name: String(pl.name || ''),
      comment: '',
      owner: user.username,
      public: false,
      songCount: tracks.length,
      duration: Math.round(totalDuration),
      created: pl.createdAt ? new Date(pl.createdAt).toISOString() : new Date().toISOString(),
      changed: pl.createdAt ? new Date(pl.createdAt).toISOString() : new Date().toISOString(),
      coverArt: 'pl-' + String(pl.id),
      entry: mapChildren(tracks),
    },
  })
})

endpoint('createPlaylist', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const params = req.subsonicParams
  const playlistId = pStr(params, 'playlistId')
  const name = pStr(params, 'name')
  const songIds = pStrArray(params, 'songId')

  const userData = getLibraryUserData(user.id)
  let playlists = [...(userData.playlists || [])]

  // 若指定了 playlistId 且存在 → 更新
  if (playlistId) {
    const idx = playlists.findIndex((p) => String(p.id) === playlistId)
    if (idx >= 0) {
      if (name) playlists[idx] = { ...playlists[idx], name }
      if (songIds.length) {
        const trackKeys = songIdsToTrackKeys(songIds)
        playlists[idx] = { ...playlists[idx], trackKeys }
      }
      setLibraryUserData(user.id, { playlists })
      return sendOk(res, req, {})
    }
  }

  // 创建新歌单
  if (!name) return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter name is missing.')
  const newPl = {
    id: 'pl_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
    name,
    createdAt: Date.now(),
    trackKeys: songIdsToTrackKeys(songIds),
    trackSnapshots: {},
    coverUrl: '',
    coverMode: 'auto',
    playlistType: 'custom',
    importSource: '',
    importUrl: '',
    lastSyncedAt: 0,
    lastRemoteSyncedAt: 0,
    remoteAutoSync: true,
  }
  playlists = [newPl, ...playlists]
  setLibraryUserData(user.id, { playlists })
  sendOk(res, req, {})
})

endpoint('updatePlaylist', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const params = req.subsonicParams
  const playlistId = pStr(params, 'playlistId')
  if (!playlistId) return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter playlistId is missing.')

  const name = pStr(params, 'name')
  const songIds = pStrArray(params, 'songId')

  const userData = getLibraryUserData(user.id)
  const playlists = [...(userData.playlists || [])]
  const idx = playlists.findIndex((p) => String(p.id) === playlistId)
  if (idx < 0) return sendError(res, req, ERR.NOT_FOUND, 'Playlist not found.')

  const updated = { ...playlists[idx] }
  if (name) updated.name = name
  if (songIds.length) {
    updated.trackKeys = songIdsToTrackKeys(songIds)
  }
  playlists[idx] = updated
  setLibraryUserData(user.id, { playlists })
  sendOk(res, req, {})
})

endpoint('deletePlaylist', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const id = pStr(req.subsonicParams, 'id')
  if (!id) return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.')

  const userData = getLibraryUserData(user.id)
  const playlists = (userData.playlists || []).filter((p) => String(p.id) !== id)
  setLibraryUserData(user.id, { playlists })
  sendOk(res, req, {})
})

/** 将 Subsonic songId 列表转换为内部 trackKeys */
function songIdsToTrackKeys(songIds) {
  const keys = []
  for (const sid of songIds) {
    const fp = resolvePathByTrackId(sid)
    if (fp) keys.push('local:' + fp)
  }
  return keys
}

// ========== 收藏 / 评分 ==========

endpoint('star', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const params = req.subsonicParams
  const id = pStr(params, 'id')
  const albumId = pStr(params, 'albumId')
  const artistId = pStr(params, 'artistId')

  const userData = getLibraryUserData(user.id)
  const updates = {}

  if (id) {
    // 收藏曲目
    const dirs = userDirs(user.id)
    const track = getTrackById(id, dirs)
    if (track) {
      const favorites = [...(userData.favorites || [])]
      const key = 'local:' + (track.filePath || '')
      if (!favorites.some((f) => f?.key === key)) {
        favorites.unshift({
          key,
          name: track.title || '',
          singer: track.artist || '',
          album: track.album || '',
          localPath: track.filePath || '',
          source: 'local',
          picUrl: '',
          img: '',
          hasPicture: Boolean(track.hasPicture),
          songId: track.trackId || id,
          duration: track.duration || '',
          year: track.year || '',
          genre: track.genre || '',
          format: track.format || '',
          savedAt: Date.now(),
        })
        updates.favorites = favorites
      }
    }
  }

  if (albumId) {
    const favoriteAlbums = [...(userData.favoriteAlbums || [])]
    const decoded = decodeAlbumId(albumId)
    const name = decoded.album
    const artist = decoded.artist
    if (name && !favoriteAlbums.some((a) => String(a?.id) === albumId)) {
      favoriteAlbums.unshift({
        id: albumId,
        name,
        artist: artist || '未知艺术家',
        cover: '',
        trackCount: 0,
        addedAt: Date.now(),
      })
      updates.favoriteAlbums = favoriteAlbums
    }
  }

  if (artistId) {
    const favoriteArtists = [...(userData.favoriteArtists || [])]
    const name = decodeArtistId(artistId)
    if (name && !favoriteArtists.some((a) => String(a?.id) === artistId)) {
      favoriteArtists.unshift({
        id: artistId,
        name,
        cover: '',
        trackCount: 0,
        albumCount: 0,
        addedAt: Date.now(),
      })
      updates.favoriteArtists = favoriteArtists
    }
  }

  if (Object.keys(updates).length) {
    setLibraryUserData(user.id, updates)
  }
  sendOk(res, req, {})
})

endpoint('unstar', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const params = req.subsonicParams
  const id = pStr(params, 'id')
  const albumId = pStr(params, 'albumId')
  const artistId = pStr(params, 'artistId')

  const userData = getLibraryUserData(user.id)
  const updates = {}

  if (id) {
    const dirs = userDirs(user.id)
    const track = getTrackById(id, dirs)
    if (track) {
      const key = 'local:' + (track.filePath || '')
      const favorites = (userData.favorites || []).filter((f) => f?.key !== key)
      updates.favorites = favorites
    }
  }

  if (albumId) {
    updates.favoriteAlbums = (userData.favoriteAlbums || []).filter((a) => String(a?.id) !== albumId)
  }

  if (artistId) {
    updates.favoriteArtists = (userData.favoriteArtists || []).filter((a) => String(a?.id) !== artistId)
  }

  if (Object.keys(updates).length) {
    setLibraryUserData(user.id, updates)
  }
  sendOk(res, req, {})
})

endpoint('getStarred2', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const userData = getLibraryUserData(user.id)
  const dirs = userDirs(user.id)

  // 收藏曲目 → Child
  const favTracks = []
  for (const f of userData.favorites || []) {
    const fp = String(f?.localPath || f?.filePath || '').replace(/^local:/, '')
    if (!fp) continue
    const trackId = f?.songId || resolveTrackIdByPath(fp)
    if (trackId) {
      const t = getTrackById(trackId, dirs)
      if (t) favTracks.push(toChild(t))
    }
  }

  // 收藏专辑 → Album
  const favAlbums = (userData.favoriteAlbums || []).map((a) => ({
    id: String(a?.id || encodeAlbumId(a?.artist, a?.name)),
    name: String(a?.name || ''),
    artist: String(a?.artist || ''),
    artistId: encodeArtistId(a?.artist || ''),
    songCount: Number(a?.trackCount) || 0,
    duration: 0,
    created: a?.addedAt ? new Date(a.addedAt).toISOString() : new Date().toISOString(),
    coverArt: String(a?.id || ''),
  }))

  // 收藏歌手 → Artist
  const favArtists = (userData.favoriteArtists || []).map((a) => ({
    id: String(a?.id || encodeArtistId(a?.name)),
    name: String(a?.name || ''),
    albumCount: Number(a?.albumCount) || 0,
    coverArt: 'ar-' + String(a?.id || ''),
    artistImageUrl: '',
  }))

  sendOk(res, req, {
    starred2: {
      artist: favArtists,
      album: favAlbums,
      song: favTracks,
    },
  })
})

// ========== 播放统计 / 其他 ==========

endpoint('scrobble', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const id = pStr(req.subsonicParams, 'id')
  const submission = pBool(req.subsonicParams, 'submission', true)
  if (!id) return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.')

  if (submission) {
    // 记录播放
    const dirs = userDirs(user.id)
    const track = getTrackById(id, dirs)
    if (track) {
      const userData = getLibraryUserData(user.id)
      const key = 'local:' + (track.filePath || '')
      const now = Date.now()

      // 更新 playStats
      const playStats = [...(userData.playStats || [])]
      const existingIdx = playStats.findIndex((s) => s?.key === key)
      if (existingIdx >= 0) {
        const s = { ...playStats[existingIdx] }
        s.count = (Number(s.count) || 0) + 1
        s.recentAts = [...(s.recentAts || []), now].slice(-50)
        s.updatedAt = now
        playStats[existingIdx] = s
      } else {
        playStats.unshift({
          key,
          name: track.title || '',
          singer: track.artist || '',
          album: track.album || '',
          localPath: track.filePath || '',
          source: 'local',
          songId: track.trackId || id,
          count: 1,
          recentAts: [now],
          playedSec: 0,
          updatedAt: now,
        })
      }

      // 更新 recentPlays
      const recentPlays = [...(userData.recentPlays || [])]
      const recIdx = recentPlays.findIndex((r) => r?.key === key)
      const recEntry = {
        key,
        name: track.title || '',
        singer: track.artist || '',
        album: track.album || '',
        localPath: track.filePath || '',
        source: 'local',
        songId: track.trackId || id,
        playedAt: now,
      }
      if (recIdx >= 0) recentPlays.splice(recIdx, 1)
      recentPlays.unshift(recEntry)

      setLibraryUserData(user.id, {
        playStats: playStats.slice(0, 500),
        recentPlays: recentPlays.slice(0, 100),
      })
    }
  }
  // submission=false 为 now-playing 通知，直接返回成功
  sendOk(res, req, {})
})

endpoint('getRandomSongs', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const size = Math.min(500, Math.max(1, pInt(req.subsonicParams, 'size', 50)))
  const dirs = userDirs(user.id)
  const all = getAllCachedTracks(dirs)
  if (!all.length) {
    return sendOk(res, req, { randomSongs: { song: [] } })
  }
  // 随机抽样
  const shuffled = [...all]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }
  const picked = shuffled.slice(0, size)
  sendOk(res, req, { randomSongs: { song: mapChildren(picked) } })
})

endpoint('getSimilarSongs2', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const id = pStr(req.subsonicParams, 'id')
  const count = Math.min(200, Math.max(1, pInt(req.subsonicParams, 'count', 50)))
  if (!id) return sendError(res, req, ERR.MISSING_PARAM, 'Required parameter id is missing.')

  // id 是 artistId，获取同歌手的曲目
  const artistName = decodeArtistId(id)
  const dirs = userDirs(user.id)
  const { items } = queryCachedTracks({ dirs, artist: artistName, limit: count, page: 1 })
  sendOk(res, req, { similarSongs2: { song: mapChildren(items) } })
})

endpoint('getLyrics', async (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const artist = pStr(req.subsonicParams, 'artist')
  const title = pStr(req.subsonicParams, 'title')

  // 从本地库查找匹配曲目并读取内嵌歌词
  const dirs = userDirs(user.id)
  const { items } = queryCachedTracks({ dirs, q: title, limit: 10 })
  let lyric = ''
  for (const t of items) {
    if (title && t.title && !t.title.toLowerCase().includes(title.toLowerCase())) continue
    if (artist && t.artist && !t.artist.toLowerCase().includes(artist.toLowerCase())) continue
    const fp = resolvePathByTrackId(t.trackId)
    if (fp) {
      try {
        const meta = await readMeta(fp)
        if (meta?.lyric) {
          lyric = String(meta.lyric)
          break
        }
      } catch { /* ignore */ }
    }
  }

  sendOk(res, req, {
    lyrics: {
      artist,
      title,
      _: lyric,
    },
  })
})

endpoint('getUser', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  sendOk(res, req, {
    user: {
      username: user.username,
      email: user.email || '',
      scrobblingEnabled: true,
      downloadRole: true,
      streamRole: true,
      jukeboxRole: true,
      shareRole: true,
      videoConversionRole: true,
      settingsRole: user.role === 'admin',
      podcastRole: true,
      coverArtRole: true,
      commentRole: true,
      uploadRole: false,
      playlistRole: true,
    },
  })
})

// ========== OpenSubsonic 扩展 ==========

endpoint('getOpenSubsonicExtensions', (req, res) => {
  sendOk(res, req, {
    openSubsonicExtensions: {
      extension: [
        { name: 'formPost', versions: [1] },
        { name: 'songLyrics', versions: [1] },
        { name: 'transcodeOffset', versions: [1] },
        { name: 'albumInfo', versions: [1] },
        { name: 'artistInfo', versions: [1] },
      ],
    },
  })
})

endpoint('getAlbumInfo2', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const id = pStr(req.subsonicParams, 'id')
  // 返回空 stub
  sendOk(res, req, {
    albumInfo: {
      notes: '',
      musicBrainzId: '',
      lastFmUrl: '',
      smallImageUrl: '',
      mediumImageUrl: '',
      largeImageUrl: '',
    },
  })
})

endpoint('getArtistInfo2', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const id = pStr(req.subsonicParams, 'id')
  // 返回空 stub
  sendOk(res, req, {
    artistInfo: {
      biography: '',
      musicBrainzId: '',
      lastFmUrl: '',
      smallImageUrl: '',
      mediumImageUrl: '',
      largeImageUrl: '',
    },
  })
})

endpoint('getTopSongs', (req, res) => {
  const user = requireUser(req, res)
  if (!user) return
  const artist = pStr(req.subsonicParams, 'artist')
  const count = Math.min(100, Math.max(1, pInt(req.subsonicParams, 'count', 50)))
  const dirs = userDirs(user.id)
  const { items } = queryCachedTracks({ dirs, artist, limit: count, page: 1 })
  sendOk(res, req, { topSongs: { song: mapChildren(items) } })
})

endpoint('getScanStatus', (req, res) => {
  const status = getLibraryScanStatus()
  sendOk(res, req, {
    scanStatus: {
      scanning: Boolean(status.running),
      count: Number(status.scanned) || 0,
    },
  })
})

endpoint('startScan', (req, res) => {
  try {
    startLibraryScanJob()
  } catch { /* 扫描启动失败不影响响应 */ }
  const status = getLibraryScanStatus()
  sendOk(res, req, {
    scanStatus: {
      scanning: Boolean(status.running),
      count: Number(status.scanned) || 0,
    },
  })
})

// ========== 注册所有路由（含 .view 后缀变体） ==========

for (const [name, handler] of Object.entries(routes)) {
  subsonicRouter.get(`/${name}`, handler)
  subsonicRouter.get(`/${name}.view`, handler)
  subsonicRouter.post(`/${name}`, handler)
  subsonicRouter.post(`/${name}.view`, handler)
  subsonicRouter.head(`/${name}`, handler)
  subsonicRouter.head(`/${name}.view`, handler)
}
