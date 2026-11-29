# lemon-muisc-ext

独立的 **Subsonic API 兼容层代理**（standalone Docker container），把 Subsonic 协议翻译成 lemon-music 私有 REST API。

> ⚠️ 本项目是**独立代理/适配层**，不修改 lemon-music 原项目任何代码。

## 架构

```
Subsonic 客户端 (Ultrasonic 等)
        │
        ▼  Subsonic 协议 (/rest/*)
┌─────────────────────────┐
│  lemon-muisc-ext :7984  │  ← 本项目（协议转换代理）
└────────────┬────────────┘
             │  lemon-music 私有 REST (/api/v1/*, Bearer token)
             ▼
┌─────────────────────────┐
│  lemon-music :7983      │  ← 原版服务，零改动
└─────────────────────────┘
```

## 特性

- 兼容 Subsonic 1.16.1 + OpenSubsonic（`f=json` / `f=xml` 双格式）
- 支持全部常用端点：浏览 / 搜索 / 流媒体（含 Range）/ 封面 / 歌单 / 收藏 / 歌词 / 扫描
- 鉴权：`u&p` 明文、`p=enc:<hex>`、`t&s` md5 token（三种全支持）
- 零数据库：纯代理，状态仅内存（lemon-music session token 缓存）
- 仅一个运行时依赖（express），HTTP 调用使用 Node 原生 `fetch`

## 快速开始

### 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `LEMON_HOST` | `http://lemon-music:7983` | lemon-music 服务地址 |
| `LEMON_USER` | `admin123` | lemon-music 用户名（同时是 Subsonic 用户名） |
| `LEMON_PASS` | `admin123` | lemon-music 密码（同时是 Subsonic 密码） |
| `PORT` | `7984` | 代理监听端口 |

### Docker Compose 部署

```bash
docker compose up -d
```

在 Subsonic 客户端（如 Ultrasonic）里配置：

- 服务器地址：`http://<主机>:7984`
- 用户名 / 密码：`LEMON_USER` / `LEMON_PASS`
- 内部会自动访问 `/rest/ping.view` 探测

### 本地运行

```bash
npm install
LEMON_HOST=http://localhost:7983 LEMON_USER=admin123 LEMON_PASS=admin123 npm start
```

## 已实现端点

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
| 其他 | `getOpenSubsonicExtensions` | 本地应答 |
| 扫描 | `getScanStatus` `startScan` | `GET /api/v1/library/scan-status` / `POST .../scan-start` |

所有端点均支持 `.view` 后缀（`/rest/ping.view`）以及 GET/POST/HEAD 方法。

## ID 约定

| 对象 | ID 格式 |
|------|---------|
| 曲目（Child） | lemon-music `trackId`（UUID） |
| 歌手（Artist） | `ar-<encodeURIComponent(歌手名)>` |
| 专辑（Album） | `al-<encodeURIComponent(专辑艺术家)>::<encodeURIComponent(专辑名)>` |

## 项目结构

```
lemon-muisc-ext/
├── src/
│   ├── index.js          # Express 入口
│   ├── config.js         # 环境变量配置
│   ├── lemon-client.js   # lemon-music API 客户端（登录/曲库/播放/歌单）
│   ├── auth.js           # Subsonic 鉴权中间件（u&p / u&t&s / enc:）
│   ├── respond.js        # Subsonic XML/JSON 响应构建器
│   ├── mappers.js        # lemon-music 对象 → Subsonic Child/Artist/Album
│   └── routes.js         # 全部 /rest/* 端点
├── package.json
├── Dockerfile
├── docker-compose.yml
├── README.md
└── .github/workflows/
    └── docker-matrix.yml  # CI 矩阵构建（amd64 + arm64）
```

## CI

`docker-matrix.yml` 在 push 到 `main` 时构建多架构镜像（`linux/amd64` + `linux/arm64` 原生 runner），
两阶段：并行 build（push-by-digest）→ manifest merge，推送至 `ghcr.io/tarocats/lemon-muisc-ext`。

## 已知限制

- 单用户代理：Subsonic 凭据必须与 `LEMON_USER` / `LEMON_PASS` 一致
- `getIndexes` / `getArtists` 单次最多返回 200 位歌手（lemon-music 分页上限）
- `scrobble` 不记录播放统计（纯代理无本地存储）
- `getLyrics` 走 lemon-music 在线歌词检索，本地嵌入歌词不保证返回

## License

MIT
