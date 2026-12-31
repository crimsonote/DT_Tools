// 作用：模组 HTTP 客户端（超时、重试、连接状态、seq 续传游标）；只做传输，不含策略与节奏。
// 模组 HTTP 客户端（ai-player，协议 v1）
// 零依赖：默认用全局 fetch，可注入 transport / fetchImpl 做单测。
// 负责超时、有限重试、连接状态、按 seq 续传游标与重连。

export class ClientError extends Error {
  constructor(message, { code = 'client_error', status = 0, retryable = false, cause = null } = {}) {
    super(message);
    this.name = 'ClientError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    if (cause) this.cause = cause;
  }
}

function buildQuery(query) {
  if (!query) return '';
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    usp.set(k, String(v));
  }
  const s = usp.toString();
  return s ? `?${s}` : '';
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 模组 HTTP 客户端。
 * 选项：{baseUrl, transport?, fetchImpl?, timeoutMs=5000, retries=1, retryDelayMs=100,
 *        headers?, now?, sleep?}
 * transport 形状：async ({method, path, url, query, body, headers, timeoutMs}) => {status, body} | body
 */
export class ModClient {
  constructor({
    baseUrl = 'http://127.0.0.1:19450',
    transport = null,
    fetchImpl = null,
    timeoutMs = 5000,
    retries = 1,
    retryDelayMs = 100,
    headers = {},
    now = () => Date.now(),
    sleep = defaultSleep,
  } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.transport = typeof transport === 'function' ? transport : null;
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    this.timeoutMs = Number.isFinite(timeoutMs) ? timeoutMs : 5000;
    this.retries = Number.isFinite(retries) ? Math.max(0, retries) : 1;
    this.retryDelayMs = Number.isFinite(retryDelayMs) ? Math.max(0, retryDelayMs) : 100;
    this.headers = { 'content-type': 'application/json', ...(headers || {}) };
    this.now = now;
    this.sleep = typeof sleep === 'function' ? sleep : defaultSleep;
    this.lastSeq = 0;
    this.lastEventSeq = 0;
    this.connected = false;
    this._everConnected = false;
    this.status = 'idle';
    this.lastError = null;
    this.stats = { requests: 0, failures: 0, retries: 0, reconnects: 0, timeouts: 0 };
  }

  _withTimeout(promise, timeoutMs) {
    const ms = Number(timeoutMs);
    if (!(ms > 0) || typeof setTimeout !== 'function') return promise;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.stats.timeouts++;
        reject(new ClientError(`请求超时（${ms}ms）`, { code: 'timeout', retryable: true }));
      }, ms);
      if (timer && typeof timer.unref === 'function') timer.unref();
      Promise.resolve(promise).then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); },
      );
    });
  }

  _normalizeError(err) {
    if (err instanceof ClientError) return err;
    if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
      return new ClientError('请求被中止或超时', { code: 'timeout', retryable: true, cause: err });
    }
    return new ClientError(err?.message ? String(err.message) : String(err), { code: 'network_error', retryable: true, cause: err });
  }

  async _once(method, path, { query = null, body = undefined, rawBody = false, timeoutMs = this.timeoutMs } = {}) {
    const qs = buildQuery(query);
    const url = `${this.baseUrl}${path}${qs}`;
    const headers = { ...this.headers };
    let payload;
    if (body !== undefined) {
      if (rawBody) {
        payload = String(body);
        headers['content-type'] = 'text/plain; charset=utf-8';
      } else {
        payload = JSON.parse(JSON.stringify(body));
      }
    }
    let status = 200;
    let data;
    try {
      if (this.transport) {
        const res = await this._withTimeout(Promise.resolve().then(() => this.transport({
          method, path, url, query: query || {}, body: payload, rawBody, headers, timeoutMs,
        })), timeoutMs);
        if (res && typeof res === 'object' && 'status' in res && ('body' in res || 'headers' in res)) {
          status = Number(res.status) || 0;
          data = res.body;
        } else {
          data = res;
        }
      } else if (this.fetchImpl) {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const init = {
          method,
          headers,
          ...(payload !== undefined ? { body: rawBody ? payload : JSON.stringify(payload) } : {}),
          ...(controller ? { signal: controller.signal } : {}),
        };
        const resp = await this._withTimeout(this.fetchImpl(url, init), timeoutMs);
        status = Number(resp?.status) || 0;
        const text = typeof resp?.text === 'function' ? await resp.text() : '';
        if (text) {
          try { data = JSON.parse(text); } catch { data = text; }
        }
      } else {
        throw new ClientError('没有可用的 transport/fetchImpl', { code: 'no_transport' });
      }
    } catch (err) {
      throw this._normalizeError(err);
    }
    if (status >= 400 || status === 0) {
      const retryable = status === 0 || status === 429 || status >= 500;
      throw new ClientError(`HTTP ${status} ${method} ${path}`, {
        code: status === 0 ? 'network_error' : 'http_error', status, retryable,
        cause: typeof data === 'string' ? data.slice(0, 200) : data,
      });
    }
    if (typeof data === 'string') {
      // 非 JSON 响应：尝试解析，失败按协议错误处理
      try { data = JSON.parse(data); } catch {
        throw new ClientError(`响应不是合法 JSON: ${method} ${path}`, { code: 'invalid_response', status, retryable: false });
      }
    }
    return data;
  }

  /** 发起一次请求；retryable 错误按指数退避重试 retries 次。 */
  async request(method, path, { query = null, body = undefined, rawBody = false, retries = this.retries, timeoutMs = this.timeoutMs, retryable = true } = {}) {
    let attempt = 0;
    let lastErr = null;
    for (;;) {
      this.stats.requests++;
      try {
        return await this._once(method, path, { query, body, rawBody, timeoutMs });
      } catch (err) {
        const e = this._normalizeError(err);
        lastErr = e;
        this.stats.failures++;
        if (!retryable || !e.retryable || attempt >= retries) throw e;
        attempt++;
        this.stats.retries++;
        const delay = this.retryDelayMs * attempt;
        if (delay > 0) await this.sleep(delay);
      }
    }
  }

  _markConnected() {
    if (!this.connected) {
      if (this._everConnected) this.stats.reconnects++;
      this._everConnected = true;
      this.connected = true;
      this.status = 'connected';
      this.lastError = null;
    }
  }

  _markDisconnected(err) {
    this.connected = false;
    this.status = 'disconnected';
    this.lastError = err ? (err.message || String(err)) : '未知错误';
  }

  /** 拉取全量状态（按 since 增量）。成功后更新 lastSeq 并标记已连接。 */
  async getState(since = this.lastSeq) {
    try {
      const body = await this.request('GET', '/api/ai/state', { query: { since } });
      this._markConnected();
      if (body && Number.isFinite(Number(body.seq))) this.lastSeq = Math.max(this.lastSeq, Number(body.seq));
      return body;
    } catch (err) {
      this._markDisconnected(err);
      throw err;
    }
  }

  /** 拉取事件增量（断线续传）。 */
  async getEvents(since = this.lastEventSeq, aiId = undefined) {
    try {
      const query = { since };
      if (aiId) query.aiId = aiId;
      const body = await this.request('GET', '/api/ai/events', { query });
      this._markConnected();
      if (body && Number.isFinite(Number(body.seq))) this.lastEventSeq = Math.max(this.lastEventSeq, Number(body.seq));
      return body;
    } catch (err) {
      this._markDisconnected(err);
      throw err;
    }
  }

  /** 请求模组校验自定义点；物理净空和可达性由游戏内主线程判断。 */
  async validatePoint({ aiId, x, y, radius = 0, tolerance = 0, checkReachability = false }) {
    return this.request('POST', '/api/ai/validate-point', {
      body: {
        aiId,
        x,
        y,
        radius,
        tolerance,
        checkReachability: checkReachability === true,
      },
      retries: 0,
    });
  }

  /** 续期外部控制器租约。 */
  async heartbeat() {
    return this.request('POST', '/api/ai/control', { body: { action: 'heartbeat' }, retries: 0 });
  }

  /** 外部控制器退出前暂停 AI 并停止当前移动，但保留合成玩家会话。 */
  async safeHold() {
    return this.request('POST', '/api/ai/control', { body: { action: 'safehold' }, retries: 0 });
  }

  async control(payload) {
    return this.request('POST', '/api/ai/control', { body: payload, retries: this.retries });
  }

  /** 经 WebConsole `/api/run` 执行房主命令；命令文本保持原文，不进行 JSON 序列化。 */
  async runCommand(command) {
    const text = String(command ?? '').replace(/^\//, '').trim();
    if (!text) throw new ClientError('命令不能为空', { code: 'invalid_command' });
    return this.request('POST', '/api/run', {
      body: text,
      rawBody: true,
      retries: 0,
      retryable: false,
    });
  }

  /** 提交意图；不自动重试（重试由 runtime 用同一意图 id 完成，保证幂等）。 */
  async intent(aiId, intents) {
    return this.request('POST', '/api/ai/intent', { body: { aiId, intents }, retries: 0, retryable: false });
  }

  async getMap() {
    return this.request('GET', '/api/ai/map', { retries: this.retries });
  }

  /** 拉取当前 AI 的导航图快照（含当前门态与可用边）；失败不重复提交动作。 */
  async getNav(aiId) {
    return this.request('GET', '/api/ai/nav', { query: { aiId }, retries: this.retries });
  }

  /** 重连：先拉状态，再按事件游标续传。返回 {ok, state?, events?, error?}。 */
  async reconnect({ aiId = undefined } = {}) {
    try {
      const state = await this.getState(this.lastSeq);
      const events = await this.getEvents(this.lastEventSeq, aiId);
      return { ok: true, state, events };
    } catch (err) {
      const e = this._normalizeError(err);
      this._markDisconnected(e);
      return { ok: false, error: e.message, code: e.code };
    }
  }

  resetCursor(seq = 0) {
    this.lastSeq = seq;
    this.lastEventSeq = seq;
  }

  health() {
    return {
      status: this.status,
      connected: this.connected,
      baseUrl: this.baseUrl,
      lastSeq: this.lastSeq,
      lastEventSeq: this.lastEventSeq,
      lastError: this.lastError,
      stats: { ...this.stats },
    };
  }
}

export default ModClient;
