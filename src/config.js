/**
 * 环境变量配置。
 *
 * 仅需 4 个环境变量即可运行：
 *   LEMON_HOST  lemon-music 服务地址（默认 http://lemon-music:7983）
 *   LEMON_USER  lemon-music 用户名（同时作为 Subsonic 用户名）
 *   LEMON_PASS  lemon-music 密码（同时作为 Subsonic 密码）
 *   PORT        代理监听端口（默认 7984）
 */

/** 去掉末尾斜杠的 lemon-music 根地址 */
const lemonHost = String(process.env.LEMON_HOST || 'http://lemon-music:7983').trim().replace(/\/+$/, '');

/** 代理监听端口 */
const parsedPort = Number.parseInt(String(process.env.PORT || '7984'), 10);

/** Navidrome 原生 API 会话有效期（毫秒），默认 24 小时 */
const parsedNavidromeTtl = Number.parseInt(String(process.env.NAVIDROME_SESSION_TTL_MS || '86400000'), 10);

/** 是否启用 Navidrome 原生 API（/api/* 与 /auth/*） */
const navidromeEnabled = String(process.env.NAVIDROME_ENABLED ?? 'true').trim().toLowerCase() !== 'false';

export const config = {
  /** lemon-music 服务地址 */
  lemonHost: lemonHost || 'http://lemon-music:7983',
  /** lemon-music / Subsonic / Navidrome 共用用户名 */
  lemonUser: String(process.env.LEMON_USER || 'admin123'),
  /** lemon-music / Subsonic / Navidrome 共用密码 */
  lemonPass: String(process.env.LEMON_PASS || 'admin123'),
  /** 代理监听端口 */
  port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 7984,

  // ========== Navidrome 原生 API ==========
  /** 是否启用 Navidrome 兼容层 */
  navidromeEnabled,
  /** Navidrome 会话 token 有效期（毫秒） */
  navidromeSessionTtlMs: Number.isFinite(parsedNavidromeTtl) && parsedNavidromeTtl > 0
    ? parsedNavidromeTtl
    : 86400000,
  /** token 签名密钥；留空时由 LEMON_PASS 派生（重启后 token 仍然有效） */
  navidromeSessionSecret: String(process.env.NAVIDROME_SESSION_SECRET || ''),
  /** Navidrome 响应中的服务器标识 */
  navidromeServerId: String(process.env.NAVIDROME_SERVER_ID || 'lemon-muisc-ext'),
};
