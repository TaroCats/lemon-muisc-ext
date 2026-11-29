/**
 * Subsonic API 鉴权中间件。
 * 支持三种标准方式：
 *   1. u=<用户名>&p=<明文密码>
 *   2. u=<用户名>&p=enc:<hex 编码密码>
 *   3. u=<用户名>&t=<token>&s=<salt>  token = md5(password + salt)
 *
 * 密码仅以 scrypt 哈希存储，无法直接验证 token 方式。
 * 采用折中方案：明文/enc 验证成功后将密码 base64 缓存至 user_settings(subsonic.pw)，
 * 后续 token 验证从缓存读取。若缓存不存在则回退为错误码 40，客户端通常会改用明文重试。
 */
import crypto from 'crypto'
import { getDB } from '../../db.js'
import { findUserByUsername, verifyPassword } from '../../utils/auth.js'
import { sendError, ERR } from './respond.js'

/** 在 user_settings 中缓存密码的键名 */
const PW_CACHE_KEY = 'subsonic.pw'

function readCachedPassword(userId) {
  try {
    const db = getDB()
    if (!db || !userId) return ''
    const row = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(userId, PW_CACHE_KEY)
    if (!row?.value) return ''
    return Buffer.from(row.value, 'base64').toString('utf8')
  } catch {
    return ''
  }
}

function writeCachedPassword(userId, password) {
  try {
    const db = getDB()
    if (!db || !userId || !password) return
    const b64 = Buffer.from(password, 'utf8').toString('base64')
    db.prepare(`
      INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
      ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
    `).run(userId, PW_CACHE_KEY, b64)
  } catch { /* 忽略缓存写入失败 */ }
}

/**
 * 解析并验证 Subsonic 鉴权参数。
 * @returns {{ ok: true, user: object } | { ok: false, code: number, message: string }}
 */
function authenticate(query) {
  const username = String(query.u || '').trim()
  const passwordRaw = String(query.p || '')
  const token = String(query.t || '').trim()
  const salt = String(query.s || '').trim()

  if (!username) {
    return { ok: false, code: ERR.MISSING_PARAM, message: 'Required parameter u is missing.' }
  }

  const user = findUserByUsername(username)
  if (!user) {
    return { ok: false, code: ERR.BAD_AUTH, message: 'Wrong username or password.' }
  }

  // 方式 1/2：明文或 enc: hex
  if (passwordRaw) {
    let password = passwordRaw
    if (passwordRaw.startsWith('enc:')) {
      try {
        password = Buffer.from(passwordRaw.slice(4), 'hex').toString('utf8')
      } catch {
        return { ok: false, code: ERR.BAD_AUTH, message: 'Wrong username or password.' }
      }
    }
    if (verifyPassword(password, user.password_hash)) {
      writeCachedPassword(user.id, password)
      return { ok: true, user }
    }
    return { ok: false, code: ERR.BAD_AUTH, message: 'Wrong username or password.' }
  }

  // 方式 3：token = md5(password + salt)
  if (token && salt) {
    const cachedPw = readCachedPassword(user.id)
    if (!cachedPw) {
      return { ok: false, code: ERR.BAD_AUTH, message: 'Wrong username or password.' }
    }
    const expected = crypto.createHash('md5').update(cachedPw + salt).digest('hex')
    if (expected === token.toLowerCase()) {
      return { ok: true, user }
    }
    return { ok: false, code: ERR.BAD_AUTH, message: 'Wrong username or password.' }
  }

  return { ok: false, code: ERR.MISSING_PARAM, message: 'Required parameter p or t is missing.' }
}

/**
 * Express 中间件：鉴权通过后将用户挂载到 req.subsonicUser。
 * 对 ping / getLicense 免鉴权（协议允许无凭据探测）。
 */
export function subsonicAuth(req, res, next) {
  // 从 query 或 urlencoded body 合并参数
  const params = { ...req.query, ...(req.body && typeof req.body === 'object' ? req.body : {}) }
  req.subsonicParams = params

  // 提取端点名（去掉 .view 后缀）
  const pathParts = String(req.path || '').split('/').filter(Boolean)
  const lastSeg = pathParts[pathParts.length - 1] || ''
  const endpoint = lastSeg.replace(/\.view$/i, '')
  req.subsonicEndpoint = endpoint

  // ping / getLicense 允许无凭据探测，但错误凭据必须拒绝
  const publicEndpoints = new Set(['ping', 'getLicense'])
  if (publicEndpoints.has(endpoint)) {
    const result = authenticate(params)
    if (result.ok) {
      req.subsonicUser = result.user
      return next()
    }
    // 完全未提供凭据 → 放行（协议允许无凭据探测）
    // 提供了凭据但验证失败 → 拒绝
    if (result.code === ERR.MISSING_PARAM) {
      return next()
    }
    return sendError(res, req, result.code, result.message)
  }

  const result = authenticate(params)
  if (!result.ok) {
    return sendError(res, req, result.code, result.message)
  }
  req.subsonicUser = result.user
  next()
}
