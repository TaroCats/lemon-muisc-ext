/**
 * Navidrome 原生 REST API 鉴权。
 *
 * Navidrome 原生 API 的鉴权流程：
 *   1. POST /api/auth/login  { username, password } → 返回 token
 *   2. 后续 /api/* 请求携带请求头 `X-ND-Authorization: Bearer <token>`
 *
 * 本模块签发自包含（HMAC 签名）的 token，无数据库、可跨重启校验；
 * 同时支持两处 Navidrome 客户端常见的等价传参：
 *   - `Authorization: Bearer <token>`
 *   - Subsonic 请求上的 `?apiKey=<token>`（Navidrome apiKeyAuth 扩展）
 */

import crypto from 'node:crypto';

import { config } from './config.js';
import { USER_ID } from './navidrome-mappers.js';

/** 已撤销 token 的 jti 集合（仅注销后短期保留，进程内即可） */
const revokedJti = new Set();

/**
 * 取 token 签名密钥（未显式配置时由 LEMON_PASS 派生）。
 * @returns {Buffer}
 */
function signingKey() {
  const seed = config.navidromeSessionSecret || config.lemonPass || 'lemon-muisc-ext';
  return crypto.createHash('sha256').update(seed, 'utf8').digest();
}

/**
 * base64url 编码。
 * @param {string} s
 * @returns {string}
 */
function b64url(s) {
  return Buffer.from(s, 'utf8').toString('base64url');
}

/**
 * base64url 解码。
 * @param {string} s
 * @returns {string|null}
 */
function unb64url(s) {
  try {
    return Buffer.from(String(s), 'base64url').toString('utf8');
  } catch {
    return null;
  }
}

/**
 * 校验用户名 / 密码是否与代理凭据一致。
 * @param {string} username
 * @param {string} password
 * @returns {boolean}
 */
export function checkCredentials(username, password) {
  return String(username || '') === config.lemonUser && String(password || '') === config.lemonPass;
}

/**
 * 为指定用户签发 Navidrome 会话 token。
 * @param {string} username
 * @returns {{ token: string, expiresAt: number }}
 */
export function issueToken(username) {
  const now = Date.now();
  const payload = {
    u: String(username || config.lemonUser),
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + config.navidromeSessionTtlMs,
  };
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', signingKey()).update(body).digest('base64url');
  return { token: `${body}.${sig}`, expiresAt: payload.exp };
}

/**
 * 校验 token，成功返回会话信息，失败返回 null。
 * @param {string} token
 * @returns {{ username: string, jti: string, exp: number }|null}
 */
export function verifyToken(token) {
  const raw = String(token || '').trim();
  if (!raw || raw.indexOf('.') < 0) return null;
  const dot = raw.lastIndexOf('.');
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = crypto.createHmac('sha256', signingKey()).update(body).digest('base64url');
  // 定长比较，避免计时侧信道
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const json = unb64url(body);
  if (!json) return null;
  let payload;
  try {
    payload = JSON.parse(json);
  } catch {
    return null;
  }
  if (!payload || typeof payload.u !== 'string' || !payload.jti) return null;
  if (Number(payload.exp) <= Date.now()) return null;
  if (revokedJti.has(String(payload.jti))) return null;
  return { username: payload.u, jti: String(payload.jti), exp: Number(payload.exp) };
}

/**
 * 注销 token（加入进程内撤销表）。
 * @param {string} token
 */
export function revokeToken(token) {
  const session = verifyToken(token);
  if (session) revokedJti.add(session.jti);
}

/**
 * 从请求中提取 Navidrome token：
 *   X-ND-Authorization: Bearer <token>
 *   Authorization: Bearer <token>
 *   ?apiKey=<token>
 * @param {object} req
 * @returns {string}
 */
export function tokenFromRequest(req) {
  const nd = String(req?.get?.('X-ND-Authorization') || req?.headers?.['x-nd-authorization'] || '');
  if (/^Bearer\s+/i.test(nd)) return nd.replace(/^Bearer\s+/i, '').trim();
  const auth = String(req?.get?.('Authorization') || req?.headers?.authorization || '');
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const apiKey = req?.query?.apiKey ?? req?.body?.apiKey;
  if (apiKey) return String(Array.isArray(apiKey) ? apiKey[0] : apiKey);
  return '';
}

/**
 * 若请求携带了有效 Navidrome token，返回会话；否则返回 null。
 * @param {object} req
 * @returns {{ username: string, jti: string, exp: number }|null}
 */
export function navidromeSession(req) {
  return verifyToken(tokenFromRequest(req));
}

/**
 * Navidrome 原生 API 登录响应体。
 * @param {string} username
 * @returns {object}
 */
export function loginResponse(username) {
  const { token, expiresAt } = issueToken(username);
  return {
    token,
    expiresAt,
    id: USER_ID,
    name: String(username || config.lemonUser),
    username: String(username || config.lemonUser),
    isAdmin: true,
  };
}
