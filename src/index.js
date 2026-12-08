/**
 * lemon-muisc-ext — 独立 Subsonic API 兼容层代理入口。
 *
 * 架构：
 *   Subsonic 客户端 (Ultrasonic 等)
 *        │  /rest/*
 *        ▼
 *   lemon-muisc-ext :7984   ← 本服务（协议转换）
 *        │  /api/v1/*（Bearer token）
 *        ▼
 *   lemon-music :7983       ← 原版服务，零改动
 */
import express from 'express';

import { config } from './config.js';
import { LemonClient } from './lemon-client.js';
import { createRoutes } from './routes.js';
import { createNavidromeAuthRoutes, createNavidromeRoutes } from './navidrome-routes.js';

/** 服务版本 */
const SERVER_VERSION = '1.1.0';

/**
 * 启动代理服务。
 * @returns {Promise<void>}
 */
async function main() {
  const lemon = new LemonClient({
    host: config.lemonHost,
    username: config.lemonUser,
    password: config.lemonPass,
  });

  // 启动时预登录：后台进行、绝不阻断监听（请求路径会按需重试登录）
  lemon.login().then(
    () => console.log(`[lemon-muisc-ext] 已登录 lemon-music: ${config.lemonHost}`),
    (e) => console.warn(`[lemon-muisc-ext] 启动登录失败（将在请求时重试）: ${e.message}`),
  );

  const app = express();
  app.disable('x-powered-by');

  // Subsonic 客户端常用 form POST；也兼容 JSON body
  app.use(express.urlencoded({ extended: true, limit: '5mb' }));
  app.use(express.json({ limit: '5mb' }));

  // 前端协议 1：Subsonic / OpenSubsonic
  app.use('/rest', createRoutes(lemon));

  // 前端协议 2：Navidrome 原生 REST API（/api/* 与 /auth/*）
  if (config.navidromeEnabled) {
    app.use('/api', createNavidromeRoutes(lemon));
    app.use('/auth', createNavidromeAuthRoutes(lemon));
  }

  // 根路径简易自述（便于健康检查与人工确认）
  app.get('/', (_req, res) => {
    res.json({
      ok: true,
      name: 'lemon-muisc-ext',
      version: SERVER_VERSION,
      protocols: ['subsonic', 'navidrome'],
      subsonic: '/rest/*',
      navidrome: config.navidromeEnabled ? '/api/*' : null,
      upstream: config.lemonHost,
    });
  });

  // 404 兜底（未匹配的路由）
  app.use((_req, res) => {
    res.status(404).json({ ok: false, error: 'Not found' });
  });

  app.listen(config.port, () => {
    console.log(`[lemon-muisc-ext] 协议代理已启动: :${config.port} → ${config.lemonHost}`);
    console.log(`[lemon-muisc-ext] Subsonic:   http://localhost:${config.port}/rest/ping.view`);
    if (config.navidromeEnabled) {
      console.log(`[lemon-muisc-ext] Navidrome:  POST http://localhost:${config.port}/api/auth/login`);
    }
  });
}

main().catch((e) => {
  console.error('[lemon-muisc-ext] 启动失败:', e);
  process.exit(1);
});
