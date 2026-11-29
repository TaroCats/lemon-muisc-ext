/**
 * Subsonic API 响应构建器 — 支持 XML（默认）与 JSON（f=json）两种格式。
 * 数据模型约定：
 *   - 标量值（string/number/boolean）→ XML 属性 / JSON 字段
 *   - 数组 → 重复子元素（XML）/ JSON 数组
 *   - 对象 → 嵌套子元素（XML）/ JSON 对象
 *   - 特殊键 "_" → XML 文本内容 / JSON "value" 字段（歌词等）
 */

export const API_VERSION = '1.16.1'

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
}

function escapeXmlText(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeXmlAttr(s) {
  return escapeXmlText(s).replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

/** 将 JS 值序列化为 XML 元素 */
function toXml(name, val) {
  if (val === null || val === undefined) return `<${name}/>`
  if (Array.isArray(val)) {
    return val.map((item) => toXml(name, item)).join('')
  }
  if (typeof val !== 'object') {
    return `<${name}>${escapeXmlText(String(val))}</${name}>`
  }
  const attrs = []
  const children = []
  let text = ''
  for (const [key, v] of Object.entries(val)) {
    if (v === null || v === undefined) continue
    if (key === '_') {
      text = escapeXmlText(String(v))
    } else if (Array.isArray(v)) {
      for (const item of v) children.push(toXml(key, item))
    } else if (typeof v === 'object') {
      children.push(toXml(key, v))
    } else {
      attrs.push(`${key}="${escapeXmlAttr(String(v))}"`)
    }
  }
  const attrStr = attrs.length ? ' ' + attrs.join(' ') : ''
  if (!children.length && !text) return `<${name}${attrStr}/>`
  return `<${name}${attrStr}>${text}${children.join('')}</${name}>`
}

/** 将 JS 值转换为 JSON 友好结构（_ 键映射为 value） */
function toJsonVal(val) {
  if (val === null || val === undefined) return null
  if (Array.isArray(val)) return val.map(toJsonVal)
  if (typeof val !== 'object') return val
  const out = {}
  for (const [key, v] of Object.entries(val)) {
    if (v === null || v === undefined) continue
    out[key === '_' ? 'value' : key] = toJsonVal(v)
  }
  return out
}

/**
 * 判断客户端期望的响应格式。
 * @returns {'json'|'xml'}
 */
export function resolveFormat(req) {
  const f = String(req.query?.f || req.body?.f || '').toLowerCase()
  return f === 'json' ? 'json' : 'xml'
}

/** 发送成功响应 */
export function sendOk(res, req, body = {}) {
  const format = resolveFormat(req)
  const wrapper = {
    status: 'ok',
    version: API_VERSION,
    ...body,
  }
  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.send(JSON.stringify({ 'subsonic-response': toJsonVal(wrapper) }))
  } else {
    let children = ''
    for (const [key, val] of Object.entries(body)) {
      children += toXml(key, val)
    }
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n'
      + `<subsonic-response xmlns="http://subsonic.org/restapi" status="ok" version="${API_VERSION}">`
      + children
      + '</subsonic-response>'
    res.setHeader('Content-Type', 'application/xml; charset=utf-8')
    res.send(xml)
  }
}

/** 发送错误响应 */
export function sendError(res, req, code, message) {
  const format = resolveFormat(req)
  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.send(JSON.stringify({
      'subsonic-response': {
        status: 'failed',
        version: API_VERSION,
        error: { code, message },
      },
    }))
  } else {
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n'
      + `<subsonic-response xmlns="http://subsonic.org/restapi" status="failed" version="${API_VERSION}">`
      + `<error code="${code}" message="${escapeXmlAttr(message)}"/>`
      + '</subsonic-response>'
    res.setHeader('Content-Type', 'application/xml; charset=utf-8')
    res.send(xml)
  }
}
