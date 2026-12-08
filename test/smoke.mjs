/**
 * 烟雾测试：不依赖真实 lemon-music，用内存 FakeLemonClient 验证
 * Subsonic 与 Navidrome 两套前端协议均可正常工作。
 *
 * 运行：node test/smoke.mjs
 */

import assert from 'node:assert/strict';

// 必须先设置环境变量，再动态导入（config 在模块加载时读取 env）
process.env.LEMON_USER = 'tester';
process.env.LEMON_PASS = 'secret';
process.env.NAVIDROME_SESSION_TTL_MS = '60000';

const express = (await import('express')).default;
const { createRoutes } = await import('../src/routes.js');
const { createNavidromeRoutes, createNavidromeAuthRoutes } = await import('../src/navidrome-routes.js');
const { issueToken, verifyToken } = await import('../src/navidrome-auth.js');
const { toNavidromeSong, listResponse } = await import('../src/navidrome-mappers.js');

// ========== 内存假后端 ==========
const TRACKS = [{
  trackId: 't-1',
  filePath: '/music/Album A/01 - A Song.mp3',
  title: 'A Song',
  artist: 'Artist A',
  albumArtist: 'Artist A',
  album: 'Album A',
  duration: 180,
  size: 3_000_000,
  format: 'mp3',
  mtime: 1_700_000_000_000,
  year: 2020,
  genre: 'Pop',
  hasPicture: true,
}];

class FakeLemonClient {
  constructor() {
    this.userData = {
      revision: 1,
      playlists: [],
      favorites: [],
      favoriteAlbums: [],
      favoriteArtists: [],
    };
  }

  async login() { return { token: 'fake' }; }
  async ensureToken() { return 'fake'; }
  async getTracks(params = {}) {
    let data = [...TRACKS];
    if (params.q) data = data.filter((t) => JSON.stringify(t).toLowerCase().includes(String(params.q).toLowerCase()));
    if (params.album) data = data.filter((t) => t.album === params.album);
    if (params.artist) data = data.filter((t) => t.artist === params.artist || t.albumArtist === params.artist);
    return { ok: true, data, total: data.length, page: 1, limit: 200 };
  }
  async getAllTracks() { return { ok: true, data: [...TRACKS], total: TRACKS.length }; }
  async getTrack(id) { return TRACKS.find((t) => t.trackId === id) || null; }
  async getTracksByPaths(paths) {
    return { ok: true, data: TRACKS.filter((t) => paths.includes(t.filePath)) };
  }
  async getArtists() { return { ok: true, data: [{ name: 'Artist A', albumCount: 1, trackCount: 1 }], total: 1 }; }
  async getAlbums() {
    return { ok: true, data: [{ name: 'Album A', artist: 'Artist A', trackCount: 1, duration: 180, year: 2020 }], total: 1 };
  }
  async getUserData() { return this.userData; }
  async mutateUserData(mutator) {
    const patch = mutator(this.userData);
    if (patch) Object.assign(this.userData, patch);
    return { ok: true };
  }
  async getScanStatus() { return { ok: true, scan: { running: false, scanned: 1 } }; }
  async startScan() { return { ok: true }; }
  async getLyric() { return { ok: true, lyric: '' }; }
  async getPlayUrl() { throw new Error('stream not exercised in smoke test'); }
  async openStream() { throw new Error('stream not exercised in smoke test'); }
  async openCover() { throw new Error('cover not exercised in smoke test'); }
}

// ========== 应用 ==========
const app = express();
app.disable('x-powered-by');
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
const lemon = new FakeLemonClient();
app.use('/rest', createRoutes(lemon));
app.use('/api', createNavidromeRoutes(lemon));
app.use('/auth', createNavidromeAuthRoutes(lemon));

const server = app.listen(0);
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

/**
 * 发起 JSON 请求。
 * @param {string} path
 * @param {object} [opts]
 */
async function call(path, opts = {}) {
  const res = await fetch(base + path, opts);
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = text; }
  return { status: res.status, body };
}

try {
  // ---- 单元：token 签发与校验 ----
  const { token } = issueToken('tester');
  assert.ok(verifyToken(token), '签发的 token 必须可校验');
  assert.equal(verifyToken(token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a')), null,
    '篡改签名的 token 必须校验失败');

  // ---- 单元：映射与分页 ----
  const song = toNavidromeSong(TRACKS[0]);
  assert.equal(song.title, 'A Song');
  assert.equal(song.duration, 180);
  assert.equal(song.bitRate, 133);
  const page = listResponse([1, 2, 3], { startIndex: 1, count: 1 });
  assert.deepEqual(page.data, [2]);
  assert.equal(page.total, 3);

  // ---- Subsonic 基础探测 ----
  const ping = await call('/rest/ping.view?f=json');
  assert.equal(ping.body['subsonic-response'].status, 'ok');

  // ---- Navidrome 登录失败 / 成功 ----
  const badLogin = await call('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'tester', password: 'wrong' }),
  });
  assert.equal(badLogin.status, 401);

  const goodLogin = await call('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'tester', password: 'secret' }),
  });
  assert.equal(goodLogin.status, 200);
  const token2 = goodLogin.body.token;
  assert.ok(token2 && verifyToken(token2));

  // 根路径 /auth/ 也能登录
  const rootLogin = await call('/auth/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'tester', password: 'secret' }),
  });
  assert.equal(rootLogin.status, 200);

  const authHeaders = { 'X-ND-Authorization': `Bearer ${token2}` };

  // ---- 无 token 必须 401 ----
  const unauthorized = await call('/api/song');
  assert.equal(unauthorized.status, 401);

  // ---- 原生端点 ----
  const songs = await call('/api/song', { headers: authHeaders });
  assert.equal(songs.status, 200);
  assert.equal(songs.body.total, 1);
  assert.equal(songs.body.data[0].title, 'A Song');

  const albums = await call('/api/album', { headers: authHeaders });
  assert.equal(albums.body.data[0].name, 'Album A');

  const search = await call('/api/search?q=Song', { headers: authHeaders });
  assert.equal(search.body.data.songs.length, 1);

  const genres = await call('/api/genre', { headers: authHeaders });
  assert.equal(genres.body.data[0].name, 'Pop');

  const insights = await call('/api/insights', { headers: authHeaders });
  assert.equal(insights.body.songCount, 1);

  // ---- Navidrome token 也能访问 Subsonic（apiKeyAuth） ----
  const viaHeader = await call('/rest/getStarred2.view?f=json', { headers: authHeaders });
  assert.equal(viaHeader.body['subsonic-response'].status, 'ok');

  const viaApiKey = await call(`/rest/getStarred2.view?f=json&apiKey=${encodeURIComponent(token2)}`);
  assert.equal(viaApiKey.body['subsonic-response'].status, 'ok');

  const ext = await call('/rest/getOpenSubsonicExtensions.view?u=tester&p=secret&f=json');
  const names = ext.body['subsonic-response'].openSubsonicExtensions.extension.map((e) => e.name);
  assert.ok(names.includes('apiKeyAuth'), '必须声明 apiKeyAuth 扩展');

  console.log('SMOKE_OK: Subsonic 与 Navidrome 双协议测试全部通过');
} finally {
  server.close();
}
