/**
 * Subsonic API 鉴权中间件。
 *
 * 支持三种标准方式（凭据与 LEMON_USER / LEMON_PASS 校验）：
 *   1. u=<用户名>&p=<明文密码>
 *   2. u=<用户名>&p=enc:<hex 编码密码>
 *   3. u=<用户名>&t=<token>&s=<salt>   token = md5(password + salt)
 *
 * ping / getLicense 允许无凭据探测（协议允许）；提供错误凭据仍会拒绝。
 */
import crypto from 'node:crypto';
import { config } from './config.js';
import { sendError, ERR } from './respond.js';
import { navidromeSession } from './navidrome-auth.js';

/** 允许无凭据探测的端点 */
const PUBLIC_ENDPOINTS = new Set(['ping', 'getLicense']);

/**
 * 计算字符串的 md5 hex。
 * @param {string} s
 * @returns {string}
 */
function md5hex(s) {
  return crypto.createHash('md5').update(String(s), 'utf8').digest('hex');
}

/**
 * 从请求路径提取端点名（去掉 .view 后缀）。
 * @param {object} req
 * @returns {string}
 */
function extractEndpoint(req) {
  const parts = String(req.path || '').split('/').filter(Boolean);
  const last = parts[parts.length - 1] || '';
  return last.replace(/\.view$/i, '');
}

/**
 * 取参数第一个值（重复参数会被 Express 解析为数组）。
 * @param {*} v
 * @returns {*}
 */
function firstValue(v) {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * 解析并验证 Subsonic 鉴权参数。
 * @param {object} params 合并后的 query/body 参数
 * @returns {{ ok: true } | { ok: false, code: number, message: string }}
 */
function authenticate(params) {
  const username = String(firstValue(params.u) ?? '').trim();
  const passwordRaw = String(firstValue(params.p) ?? '');
  const token = String(firstValue(params.t) ?? '').trim();
  const salt = String(firstValue(params.s) ?? '').trim();

  if (!username) {
    return { ok: false, code: ERR.MISSING_PARAM, message: 'Required parameter u is missing.' };
  }
  if (username !== config.lemonUser) {
    return { ok: false, code: ERR.BAD_AUTH, message: 'Wrong username or password.' };
  }

  // 方式 1/2：明文或 enc: hex
  if (passwordRaw) {
    let password = passwordRaw;
    if (passwordRaw.startsWith('enc:')) {
      password = Buffer.from(passwordRaw.slice(4), 'hex').toString('utf8');
    }
    if (password === config.lemonPass) {
      return { ok: true };
    }
    return { ok: false, code: ERR.BAD_AUTH, message: 'Wrong username or password.' };
  }

  // 方式 3：token = md5(password + salt)
  if (token && salt) {
    const expected = md5hex(config.lemonPass + salt);
    if (expected === token.toLowerCase()) {
      return { ok: true };
    }
    return { ok: false, code: ERR.BAD_AUTH, message: 'Wrong username or password.' };
  }

  return { ok: false, code: ERR.MISSING_PARAM, message: 'Required parameter p or t is missing.' };
}

/**
 * Express 中间件：鉴权通过后挂载 req.subsonicParams / req.subsonicEndpoint。
 * @param {object} req
 * @param {object} res
 * @param {Function} next
 */
export function authMiddleware(req, res, next) {
  const params = {
    ...req.query,
    ...(req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : {}),
  };
  req.subsonicParams = params;
  const endpoint = extractEndpoint(req);
  req.subsonicEndpoint = endpoint;

  // Navidrome apiKeyAuth 扩展：X-ND-Authorization / Authorization / ?apiKey=
  // 携带有效 Navidrome 会话 token 时同样允许访问 Subsonic 端点。
  const ndSession = navidromeSession(req);
  if (ndSession) {
    req.navidromeUser = ndSession.username;
    next();
    return;
  }

  const result = authenticate(params);
  if (result.ok) {
    next();
    return;
  }

  // 完全未提供凭据的 ping/getLicense 探测放行；提供错误凭据必须拒绝
  if (PUBLIC_ENDPOINTS.has(endpoint) && result.code === ERR.MISSING_PARAM) {
    next();
    return;
  }
  sendError(res, req, result.code, result.message);
}
