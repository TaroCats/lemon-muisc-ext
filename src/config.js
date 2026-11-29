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

export const config = {
  /** lemon-music 服务地址 */
  lemonHost: lemonHost || 'http://lemon-music:7983',
  /** lemon-music / Subsonic 共用用户名 */
  lemonUser: String(process.env.LEMON_USER || 'admin123'),
  /** lemon-music / Subsonic 共用密码 */
  lemonPass: String(process.env.LEMON_PASS || 'admin123'),
  /** 代理监听端口 */
  port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 7984,
};
