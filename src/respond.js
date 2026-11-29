/**
 * Subsonic API 响应构建器 — 支持 XML（默认）与 JSON（f=json）两种格式。
 *
 * 数据模型约定：
 *   - 标量值（string/number/boolean）→ XML 属性 / JSON 字段
 *   - 数组 → 重复子元素（XML）/ JSON 数组
 *   - 对象 → 嵌套子元素（XML）/ JSON 对象
 *   - 特殊键 "_" → XML 文本内容 / JSON "value" 字段（歌词等）
 */

/** Subsonic 协议版本 */
export const API_VERSION = '1.16.1';

/** 服务端类型标识（OpenSubsonic 扩展字段） */
export const SERVER_TYPE = 'lemon-music-ext';

/** 代理自身版本 */
export const SERVER_VERSION = '1.0.0';

/** Subsonic 标准错误码 */
export const ERR = {
  GENERIC: 0,
  MISSING_PARAM: 10,
  CLIENT_UPGRADE: 20,
  SERVER_UPGRADE: 30,
  BAD_AUTH: 40,
  TOKEN_NOT_SUPPORTED: 41,
  NOT_AUTHORIZED: 50,
  NOT_FOUND: 60,
  MISSING_DATA: 70,
};

/**
 * 转义 XML 文本节点内容。
 * @param {*} s
 * @returns {string}
 */
function escapeXmlText(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * 转义 XML 属性值。
 * @param {*} s
 * @returns {string}
 */
function escapeXmlAttr(s) {
  return escapeXmlText(s).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/**
 * 将 JS 值序列化为 XML 元素。
 * @param {string} name 元素名
 * @param {*} val 值
 * @returns {string}
 */
function toXml(name, val) {
  if (val === null || val === undefined) return `<${name}/>`;
  if (Array.isArray(val)) {
    return val.map((item) => toXml(name, item)).join('');
  }
  if (typeof val !== 'object') {
    return `<${name}>${escapeXmlText(String(val))}</${name}>`;
  }
  const attrs = [];
  const children = [];
  let text = '';
  for (const [key, v] of Object.entries(val)) {
    if (v === null || v === undefined) continue;
    if (key === '_') {
      text = escapeXmlText(String(v));
    } else if (Array.isArray(v)) {
      for (const item of v) children.push(toXml(key, item));
    } else if (typeof v === 'object') {
      children.push(toXml(key, v));
    } else {
      attrs.push(`${key}="${escapeXmlAttr(String(v))}"`);
    }
  }
  const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
  if (!children.length && !text) return `<${name}${attrStr}/>`;
  return `<${name}${attrStr}>${text}${children.join('')}</${name}>`;
}

/**
 * 将 JS 值转换为 JSON 友好结构（"_" 键映射为 "value"）。
 * @param {*} val
 * @returns {*}
 */
function toJsonVal(val) {
  if (val === null || val === undefined) return null;
  if (Array.isArray(val)) return val.map(toJsonVal);
  if (typeof val !== 'object') return val;
  const out = {};
  for (const [key, v] of Object.entries(val)) {
    if (v === null || v === undefined) continue;
    out[key === '_' ? 'value' : key] = toJsonVal(v);
  }
  return out;
}

/**
 * 判断客户端期望的响应格式。
 * @param {object} req Express 请求对象
 * @returns {'json'|'xml'}
 */
export function resolveFormat(req) {
  const f = String(req?.query?.f || req?.body?.f || '').toLowerCase();
  return f === 'json' ? 'json' : 'xml';
}

/**
 * 构建 subsonic-response 信封。
 * @param {object} body 业务字段
 * @returns {object}
 */
function envelope(body) {
  return {
    status: 'ok',
    version: API_VERSION,
    type: SERVER_TYPE,
    serverVersion: SERVER_VERSION,
    openSubsonic: true,
    ...body,
  };
}

/**
 * 发送成功响应。
 * @param {object} res Express 响应对象
 * @param {object} req Express 请求对象
 * @param {object} body 业务字段
 */
export function sendOk(res, req, body = {}) {
  const format = resolveFormat(req);
  const wrapper = envelope(body);
  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(JSON.stringify({ 'subsonic-response': toJsonVal(wrapper) }));
    return;
  }
  let children = '';
  for (const [key, val] of Object.entries(body)) {
    children += toXml(key, val);
  }
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + `<subsonic-response xmlns="http://subsonic.org/restapi" status="ok" version="${API_VERSION}"`
    + ` type="${SERVER_TYPE}" serverVersion="${SERVER_VERSION}" openSubsonic="true">`
    + children
    + '</subsonic-response>';
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.send(xml);
}

/**
 * 发送错误响应（HTTP 始终 200，错误信息在响应体内）。
 * @param {object} res Express 响应对象
 * @param {object} req Express 请求对象
 * @param {number} code Subsonic 错误码
 * @param {string} message 错误描述
 */
export function sendError(res, req, code, message) {
  const format = resolveFormat(req);
  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(JSON.stringify({
      'subsonic-response': {
        status: 'failed',
        version: API_VERSION,
        type: SERVER_TYPE,
        serverVersion: SERVER_VERSION,
        openSubsonic: true,
        error: { code, message },
      },
    }));
    return;
  }
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + `<subsonic-response xmlns="http://subsonic.org/restapi" status="failed" version="${API_VERSION}"`
    + ` type="${SERVER_TYPE}" serverVersion="${SERVER_VERSION}" openSubsonic="true">`
    + `<error code="${code}" message="${escapeXmlAttr(message)}"/>`
    + '</subsonic-response>';
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.send(xml);
}
