# lemon-muisc-ext

独立的 **协议兼容层代理**（standalone Docker container），把两种前端音乐协议翻译成 lemon-music 私有 REST API：

- **Subsonic / OpenSubsonic 1.16.1**（`/rest/*`）
- **Navidrome 原生 REST API**（`/api/*`、`/auth/*`）

> ⚠️ 本项目是**独立代理/适配层**，不修改 lemon-music 原项目任何代码。

## 架构

```
Subsonic 客户端 (Ultrasonic / Symfonium 等)
        │  Subsonic 协议 (/rest/*)
        ▼
Navidrome 客户端 (Feishin / Sonixd 等)
        │  Navidrome 原生 API (/api/* + X-ND-Authorization)
        ▼
┌─────────────────────────┐
│  lemon-muisc-ext :7984  │  ← 本项目（双协议转换代理）
└────────────┬────────────┘
             │  lemon-music 私有 REST (/api/v1/*, Bearer token)
             ▼
┌─────────────────────────┐
│  lemon-music :7983      │  ← 原版服务，零改动
└─────────────────────────┘
```

## 特性

- 双协议前端：Subsonic（1.16.1 + OpenSubsonic，`f=json` / `f=xml`）+ Navidrome 原生 JSON API
- Subsonic 鉴权：`u&p` 明文、`p=enc:<hex>`、`t&s` md5 token 三种全支持；另支持 Navidrome `apiKeyAuth`（`X-ND-Authorization` / `?apiKey=`）
- Navidrome 鉴权：`POST /api/auth/login` → token，后续请求头 `X-ND-Authorization: Bearer <token>`；token 为 HMAC 签名、无状态、可跨重启
- 常用端点全覆盖：浏览 / 搜索 / 流媒体（含 Range）/ 封面 / 歌单 / 收藏 / 歌词 / 扫描
- 零数据库：纯代理，状态仅内存（lemon-music session token 缓存 + Navidrome token 撤销表）
- 仅一个运行时依赖（express），HTTP 调用使用 Node 原生 `fetch`

## 快速开始

### 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `LEMON_HOST` | `http://lemon-music:7983` | lemon-music 服务地址 |
| `LEMON_USER` | `admin123` | lemon-music 用户名（同时是两套协议的登录用户名） |
| `LEMON_PASS` | `admin123` | lemon-music 密码（同时是两套协议的登录密码） |
| `PORT` | `7984` | 代理监听端口 |
| `NAVIDROME_ENABLED` | `true` | 是否启用 Navidrome 原生 API；设为 `false` 关闭 |
| `NAVIDROME_SESSION_TTL_MS` | `86400000` | Navidrome token 有效期（毫秒，默认 24h） |
| `NAVIDROME_SESSION_SECRET` | 空 | token HMAC 密钥；留空则由 `LEMON_PASS` 派生 |
| `NAVIDROME_SERVER_ID` | `lemon-muisc-ext` | `/api/config` 返回的服务器标识 |

### Docker Compose 部署

```bash
docker compose up -d
```

**Subsonic 客户端**（Ultrasonic 等）配置：

- 服务器地址：`http://<主机>:7984`
- 用户名 / 密码：`LEMON_USER` / `LEMON_PASS`
- 内部会自动访问 `/rest/ping.view` 探测

**Navidrome 客户端**（Feishin / Sonixd 等）配置：

- 服务器地址：`http://<主机>:7984`
- 选 Navidrome 登录方式，用户名 / 密码：`LEMON_USER` / `LEMON_PASS`
- 登录端点：`POST /api/auth/login`（也兼容 `POST /auth/`）

### 本地运行

```bash
npm install
LEMON_HOST=http://localhost:7983 LEMON_USER=admin123 LEMON_PASS=admin123 npm start
```

冒烟测试（内存假后端，无需真实 lemon-music）：

```bash
npm test
```

## Navidrome 原生 API

### 鉴权流程

```bash
# 1. 登录换取 token
curl -X POST http://localhost:7984/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin123","password":"admin123"}'
# → {"token":"<base64url>.<hmac>","expiresAt":...,"id":"nd-user-1","username":"admin123","isAdmin":true}

# 2. 后续请求携带 X-ND-Authorization
curl http://localhost:7984/api/song \
  -H 'X-ND-Authorization: Bearer <token>'
# → {"data":[...],"total":N,"startIndex":0,"endIndex":N-1}

# 3. 登出（撤销 token）
curl -X POST http://localhost:7984/api/auth/logout \
  -H 'X-ND-Authorization: Bearer <token>'
```

也接受 `Authorization: Bearer <token>` 或 `?apiKey=<token>`；同一个 token 还能直接访问
Subsonic `/rest/*`（已通过 `getOpenSubsonicExtensions` 声明 `apiKeyAuth` 扩展）。

### 已实现端点

列表端点统一返回 `{ data, total, startIndex, endIndex }`，分页参数为 `startIndex` / `count`。

| 类别 | 端点 | 说明 |
|------|------|------|
| 鉴权 | `POST /api/auth/login`、`POST /auth/`、`POST /auth/login` | 用户名密码换 token |
| 鉴权 | `POST /api/auth/logout`、`POST /auth/logout` | 撤销 token |
| 用户 | `GET /api/auth/`、`GET /api/user`、`GET /api/user/:id` | 当前用户 / 用户列表 |
| 曲目 | `GET /api/song` | 分页列表，支持 `q/album/artist/genre/year/starred/sort` |
| 曲目 | `GET /api/song/:id` | 单曲详情 |
| 曲目 | `GET /api/song/:id/stream`、`GET /api/stream/:id` | 音频流（含 Range） |
| 曲目 | `GET /api/song/:id/cover` | 封面图 |
| 专辑 | `GET /api/album`、`GET /api/album/:id`、`GET /api/album/:id/cover` | 列表 / 详情（内嵌 songs）/ 封面 |
| 歌手 | `GET /api/artist`、`GET /api/artist/:id` | 列表 / 详情（内嵌 albums、songs） |
| 流派 | `GET /api/genre` | 按曲目聚合 |
| 歌单 | `GET/POST /api/playlist`、`GET/PUT/DELETE /api/playlist/:id` | 增删改查 |
| 收藏 | `POST/DELETE /api/song/:id/star` | 收藏 / 取消收藏 |
| 搜索 | `GET /api/search?q=` | 返回 `{ data: { songs, albums, artists }, total }` |
| 系统 | `GET /api/scan-status`、`POST /api/scan`、`GET /api/config`、`GET /api/insights` | 扫描 / 配置 / 统计 |

所有 `HEAD` 请求均与 `GET` 等价（流媒体探测）。

## Subsonic 已实现端点

| 类别 | 端点 | lemon-music 映射 |
|------|------|------------------|
| 基础 | `ping` `getLicense` `getUser` | 本地应答 |
| 浏览 | `getMusicFolders` | 固定 folder（id=1, Music） |
| 浏览 | `getIndexes` `getArtists` | `GET /api/v1/library/artists` → 字母索引 |
| 浏览 | `getAlbumList2` | `GET /api/v1/library/albums`（newest/random/alphabeticalByName/starred） |
| 浏览 | `getAlbum` | `GET /api/v1/library/tracks?album=` + 专辑聚合 |
| 浏览 | `getSong` | `GET /api/v1/library/tracks/:trackId` |
| 搜索 | `search3` | `GET /api/v1/library/{tracks,artists,albums}?q=` |
| 播放 | `stream` `download` | `POST /api/v1/play/url` → 代理音频流（含 Range） |
| 播放 | `getCoverArt` | `GET /api/v1/tag/cover?path=`（内嵌封面） |
| 歌单 | `getPlaylists` `getPlaylist` `createPlaylist` `updatePlaylist` `deletePlaylist` | `GET/PUT /api/v1/library/user-data` |
| 收藏 | `star` `unstar` `getStarred2` | `GET/PUT /api/v1/library/user-data` |
| 其他 | `scrobble` | 无状态，直接 ok |
| 其他 | `getRandomSongs` | `GET /api/v1/library/tracks?all=1` 随机采样 |
| 其他 | `getLyrics` | `POST /api/v1/play/lyric` |
| 其他 | `getOpenSubsonicExtensions` | 本地应答（formPost + apiKeyAuth） |
| 扫描 | `getScanStatus` `startScan` | `GET /api/v1/library/scan-status` / `POST .../scan-start` |

所有端点均支持 `.view` 后缀（`/rest/ping.view`）以及 GET/POST/HEAD 方法。

## ID 约定

两套协议共用同一套稳定 ID：

| 对象 | ID 格式 |
|------|---------|
| 曲目（Song / Child） | lemon-music `trackId`（UUID） |
| 歌手（Artist） | `ar-<encodeURIComponent(歌手名)>` |
| 专辑（Album） | `al-<encodeURIComponent(专辑艺术家)>::<encodeURIComponent(专辑名)>` |
| 用户（Navidrome） | `nd-user-1` |

## 项目结构

```
lemon-muisc-ext/
├── src/
│   ├── index.js               # Express 入口（双协议挂载）
│   ├── config.js              # 环境变量配置（含 Navidrome 项）
│   ├── lemon-client.js        # lemon-music API 客户端
│   ├── auth.js                # Subsonic 鉴权 + Navidrome token 复用
│   ├── respond.js             # Subsonic XML/JSON 响应构建器
│   ├── mappers.js             # lemon-music → Subsonic 映射 / ID 编解码
│   ├── routes.js              # 全部 /rest/* 端点
│   ├── navidrome-auth.js      # Navidrome token 签发与校验
│   ├── navidrome-mappers.js   # lemon-music → Navidrome JSON 映射
│   └── navidrome-routes.js    # 全部 /api/* 原生端点
├── test/
│   └── smoke.mjs              # 双协议冒烟测试（内存假后端）
├── package.json
├── Dockerfile
├── docker-compose.yml
├── README.md
└── .github/workflows/
    └── docker-matrix.yml      # CI 矩阵构建（amd64 + arm64）
```

## CI

`docker-matrix.yml` 在 push 到 `main` 时构建多架构镜像（`linux/amd64` + `linux/arm64` 原生 runner），
两阶段：并行 build（push-by-digest）→ manifest merge，推送至 `ghcr.io/tarocats/lemon-muisc-ext`。

## 已知限制

- 单用户代理：Subsonic / Navidrome 凭据都必须与 `LEMON_USER` / `LEMON_PASS` 一致
- `getIndexes` / `getArtists` 单次最多返回 200 位歌手（lemon-music 分页上限）
- Navidrome `/api/song`、`/api/genre`、`/api/insights` 走 `all=1` 全量拉取后在代理侧过滤（大曲库首请求较重）
- Navidrome token 撤销表为进程内状态，重启后已登出 token 在有效期内会重新可用（如需严格吊销请配置独立 `NAVIDROME_SESSION_SECRET` 并缩短 TTL）
- `scrobble` 不记录播放统计（纯代理无本地存储）
- `getLyrics` 走 lemon-music 在线歌词检索，本地嵌入歌词不保证返回

## License

MIT
