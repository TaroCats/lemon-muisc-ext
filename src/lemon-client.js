/**
 * lemon-music REST API 客户端。
 *
 * 封装登录、曲库、播放、用户数据、扫描等接口：
 *   - 启动时（或首次请求时）自动登录获取 session token
 *   - 所有请求自动携带 `Authorization: Bearer <token>`
 *   - 遇到 401 自动重新登录并重试一次
 */

/** lemon-music API 调用错误 */
export class LemonApiError extends Error {
  /**
   * @param {string} message 错误描述
   * @param {number} status HTTP 状态码
   * @param {string} code 业务错误码
   */
  constructor(message, status = 500, code = '') {
    super(message);
    this.name = 'LemonApiError';
    this.status = status;
    this.code = code;
  }
}

/** lemon-music API 客户端 */
export class LemonClient {
  /**
   * @param {object} opts
   * @param {string} opts.host lemon-music 根地址
   * @param {string} opts.username 用户名
   * @param {string} opts.password 密码
   */
  constructor({ host, username, password }) {
    /** @type {string} */
    this.host = String(host || '').replace(/\/+$/, '');
    /** @type {string} */
    this.username = String(username || '');
    /** @type {string} */
    this.password = String(password || '');
    /** @type {string} */
    this.token = '';
    /** @type {object|null} */
    this.user = null;
  }

  /**
   * 登录 lemon-music 并缓存 session token。
   * @returns {Promise<object>} 登录响应
   */
  async login() {
    const res = await fetch(`${this.host}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: this.username,
        password: this.password,
        remember: true,
      }),
    });
    const text = await res.text();
    let body = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = {};
    }
    if (!res.ok || !body.token) {
      throw new LemonApiError(
        body.error || `登录 lemon-music 失败 (HTTP ${res.status})`,
        res.status || 500,
        'LOGIN_FAILED',
      );
    }
    this.token = String(body.token);
    this.user = body.user || null;
    return body;
  }

  /**
   * 确保已有可用 token。
   * @returns {Promise<string>}
   */
  async ensureToken() {
    if (!this.token) await this.login();
    return this.token;
  }

  /**
   * 发起带鉴权的 API 请求。
   * @param {string} method HTTP 方法
   * @param {string} path 以 / 开头的相对路径（或完整 URL）
   * @param {object} [opts]
   * @param {*} [opts.body] JSON 请求体
   * @param {object} [opts.headers] 额外请求头
   * @param {boolean} [opts.retry] 401 时是否重登重试
   * @param {boolean} [opts.raw] 是否直接返回 fetch Response
   * @returns {Promise<any>}
   */
  async request(method, path, { body, headers = {}, retry = true, raw = false } = {}) {
    await this.ensureToken();
    const url = path.startsWith('http') ? path : `${this.host}${path}`;
    const initHeaders = { Authorization: `Bearer ${this.token}`, ...headers };
    const init = { method, headers: initHeaders };
    if (body !== undefined) {
      initHeaders['Content-Type'] = initHeaders['Content-Type'] || 'application/json';
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await fetch(url, init);
    if (res.status === 401 && retry) {
      if (res.body) {
        try {
          await res.body.cancel();
        } catch {
          /* ignore */
        }
      }
      this.token = '';
      await this.login();
      return this.request(method, path, { body, headers, retry: false, raw });
    }
    if (raw) return res;
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      throw new LemonApiError(
        data.error || `lemon-music 请求失败 (HTTP ${res.status})`,
        res.status,
        data.code || '',
      );
    }
    return data;
  }

  /**
   * 将查询参数对象拼接为 query string（跳过空值）。
   * @param {object} params
   * @returns {string}
   */
  static buildQuery(params) {
    const usp = new URLSearchParams();
    for (const [key, value] of Object.entries(params || {})) {
      if (value === undefined || value === null || value === '') continue;
      usp.set(key, String(value));
    }
    const qs = usp.toString();
    return qs ? `?${qs}` : '';
  }

  // ========== 曲库 ==========

  /**
   * 分页查询曲目。
   * @param {object} [params] page/limit/q/artist/album/albumArtist/genre/sort
   * @returns {Promise<{ok: boolean, data: Array, total: number, page: number, limit: number}>}
   */
  async getTracks(params = {}) {
    return this.request('GET', `/api/v1/library/tracks${LemonClient.buildQuery(params)}`);
  }

  /**
   * 获取全部曲目（不分页）。
   * @returns {Promise<{ok: boolean, data: Array, total: number}>}
   */
  async getAllTracks() {
    return this.request('GET', '/api/v1/library/tracks?all=1');
  }

  /**
   * 按 trackId 获取单曲。
   * @param {string} trackId
   * @returns {Promise<object|null>} 曲目对象，不存在返回 null
   */
  async getTrack(trackId) {
    try {
      const res = await this.request('GET', `/api/v1/library/tracks/${encodeURIComponent(String(trackId || ''))}`);
      return res.data || null;
    } catch (e) {
      if (e instanceof LemonApiError && e.status === 404) return null;
      throw e;
    }
  }

  /**
   * 按路径批量取曲目。
   * @param {string[]} paths 文件路径数组
   * @returns {Promise<{ok: boolean, data: Array}>}
   */
  async getTracksByPaths(paths) {
    return this.request('POST', '/api/v1/library/tracks/by-paths', { body: { paths: paths || [] } });
  }

  /**
   * 歌手聚合查询。
   * @param {object} [params] page/limit/q/sort
   * @returns {Promise<{ok: boolean, data: Array, total: number}>}
   */
  async getArtists(params = {}) {
    return this.request('GET', `/api/v1/library/artists${LemonClient.buildQuery(params)}`);
  }

  /**
   * 专辑聚合查询。
   * @param {object} [params] page/limit/q/artist/album/albumArtist/sort
   * @returns {Promise<{ok: boolean, data: Array, total: number}>}
   */
  async getAlbums(params = {}) {
    return this.request('GET', `/api/v1/library/albums${LemonClient.buildQuery(params)}`);
  }

  // ========== 播放 ==========

  /**
   * 获取播放地址（相对路径 + ticket）。
   * @param {string} trackId
   * @returns {Promise<string>} 形如 /api/play/local?trackId=...&ticket=...
   */
  async getPlayUrl(trackId) {
    const data = await this.request('POST', '/api/v1/play/url', { body: { trackId: String(trackId || '') } });
    if (!data.url) {
      throw new LemonApiError('lemon-music 未返回播放地址', 502, 'NO_PLAY_URL');
    }
    return String(data.url);
  }

  /**
   * 打开音频/图片流（可带 Range）。
   * @param {string} urlOrPath 完整 URL 或以 / 开头的相对路径
   * @param {string} [rangeHeader] Range 请求头值
   * @returns {Promise<Response>} fetch Response（调用方负责消费/关闭 body）
   */
  async openStream(urlOrPath, rangeHeader = '') {
    await this.ensureToken();
    const url = urlOrPath.startsWith('http') ? urlOrPath : `${this.host}${urlOrPath}`;
    const headers = { Authorization: `Bearer ${this.token}` };
    if (rangeHeader) headers.Range = rangeHeader;
    return fetch(url, { headers });
  }

  /**
   * 获取本地文件内嵌封面。
   * @param {string} filePath 曲目文件路径
   * @returns {Promise<Response>} fetch Response（图片二进制）
   */
  async openCover(filePath) {
    const qs = LemonClient.buildQuery({ path: String(filePath || '') });
    return this.request('GET', `/api/v1/tag/cover${qs}`, { raw: true });
  }

  /**
   * 获取歌词。
   * @param {object} body 形如 { name, singer, source: 'local' }
   * @returns {Promise<{ok: boolean, lyric: string, tlyric: string, rlyric: string, ylyric: string}>}
   */
  async getLyric(body) {
    return this.request('POST', '/api/v1/play/lyric', { body: body || {} });
  }

  // ========== 用户数据（歌单 / 收藏） ==========

  /**
   * 获取用户库数据（歌单、收藏、最近播放）。
   * @returns {Promise<object>} user-data 对象
   */
  async getUserData() {
    const res = await this.request('GET', '/api/v1/library/user-data');
    return res.data || {};
  }

  /**
   * 读取-修改-写回 user-data（带 baseRevision 冲突重试）。
   * @param {(current: object) => (object|null)} mutator 基于当前数据返回待合并的字段补丁；
   *   返回 null 表示放弃写入（例如目标不存在）
   * @returns {Promise<object>} 写回响应；放弃写入时返回 { ok: true, skipped: true }
   */
  async mutateUserData(mutator) {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = await this.getUserData();
      const patch = mutator(current);
      if (patch === null || patch === undefined) {
        return { ok: true, skipped: true };
      }
      const body = { ...patch, baseRevision: Number(current.revision) || 0 };
      try {
        return await this.request('PUT', '/api/v1/library/user-data', { body });
      } catch (e) {
        lastError = e;
        if (e instanceof LemonApiError && e.status === 409 && attempt === 0) continue;
        throw e;
      }
    }
    throw lastError || new LemonApiError('user-data 更新冲突', 409, 'REVISION_CONFLICT');
  }

  // ========== 扫描 ==========

  /**
   * 查询曲库扫描状态。
   * @returns {Promise<object>} { ok, scan, revision, ... }
   */
  async getScanStatus() {
    return this.request('GET', '/api/v1/library/scan-status');
  }

  /**
   * 启动曲库扫描。
   * @returns {Promise<object>}
   */
  async startScan() {
    return this.request('POST', '/api/v1/library/scan-start', { body: { force: false, scanAll: false } });
  }
}
