/**
 * 果唯云客服 Bot HTTP 协议客户端。
 *
 * 只做 HTTP：换 token、发消息、转人工、拉历史、知识库检索、健康探测。
 * WebSocket 属于常驻服务的职责（见 app/lib/ws-client.mjs），连接器不需要。
 *
 * 协议约定（服务端 handlers/bot）：
 *   POST /api/v1/bot/token                              { bot_id, bot_secret } -> { token }
 *   GET  /api/v1/bot/ping                               凭证校验 + 在线状态
 *   GET  /api/v1/bot/tenant                             企业名/机器人名/欢迎语/工作时间
 *   GET  /api/v1/bot/knowledge/search?q=                知识库检索
 *   POST /api/v1/bot/messages                           { session_id, content, msg_type, client_msg_id }
 *   GET  /api/v1/bot/sessions/:id/messages?page&page_size
 *   POST /api/v1/bot/sessions/:id/transfer
 *
 * 统一响应包：{ code: 0, data: {...} }，非 0 视为业务错误。
 */
import { chunkText, maskId } from './util.mjs';

export class ApiError extends Error {
  constructor(message, { status = 0, code = 0 } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export class BotApi {
  constructor({ baseUrl, botId, botSecret, timeoutMs = 15000, chunkLimit = 2000, log } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.botId = String(botId || '');
    this.botSecret = String(botSecret || '');
    this.timeoutMs = Number(timeoutMs) || 15000;
    this.chunkLimit = Number(chunkLimit) || 2000;
    this.log = log;
    this.token = '';
    this.tokenInflight = null;
    this.tenant = null;
    this.tenantFetchedAt = 0;
    this.knowledgeDisabledUntil = 0;
  }

  get configured() {
    return Boolean(this.baseUrl && this.botId && this.botSecret);
  }

  async fetchToken({ timeoutMs = this.timeoutMs } = {}) {
    if (!this.botId || !this.botSecret) {
      throw new ApiError('缺少 bot_id / bot_secret，请检查连接器环境变量');
    }
    // 单飞互斥：并发请求在 token 空/失效时各自刷新会形成换 token 风暴，
    // 这里让同一次刷新在所有调用方之间复用同一个 Promise。
    if (this.tokenInflight) return this.tokenInflight;
    this.tokenInflight = (async () => {
      const data = await this.request('/api/v1/bot/token', {
        method: 'POST',
        auth: false,
        body: { bot_id: this.botId, bot_secret: this.botSecret },
        timeoutMs
      });
      if (!data?.token) throw new ApiError('token 接口未返回 token');
      this.token = data.token;
      this.log?.info?.('已获取 Bot token', { bot_id: maskId(this.botId) });
      return this.token;
    })();
    try {
      return await this.tokenInflight;
    } finally {
      this.tokenInflight = null;
    }
  }

  async ensureToken() {
    if (!this.token) await this.fetchToken();
    return this.token;
  }

  /** 企业资料（TTL 缓存）；失败返回 null，调用方用中性称呼兜底。 */
  async ensureTenant({ ttlMs = 10 * 60 * 1000, timeoutMs = 5000 } = {}) {
    if (this.tenantFetchedAt && Date.now() - this.tenantFetchedAt < ttlMs) return this.tenant;
    try {
      const data = await this.request('/api/v1/bot/tenant', { timeoutMs });
      this.tenant = data && typeof data === 'object' ? data : null;
    } catch (err) {
      this.tenant = null;
      this.log?.warn?.('获取企业信息失败', { error: err?.message });
    } finally {
      this.tenantFetchedAt = Date.now();
    }
    return this.tenant;
  }

  /**
   * 知识库检索。
   * 命中返回 { matched: true, faq }；未命中 { matched: false }；
   * 接口不可用返回 { matched: false, unavailable: true }（5 分钟内不再重试）。
   */
  async searchKnowledge(text, { timeoutMs = 3000 } = {}) {
    const q = String(text ?? '').trim();
    if (!q) return { matched: false, unavailable: true };
    if (this.knowledgeDisabledUntil && Date.now() < this.knowledgeDisabledUntil) {
      return { matched: false, unavailable: true };
    }
    try {
      const data = await this.request(
        `/api/v1/bot/knowledge/search?q=${encodeURIComponent(q.slice(0, 500))}`,
        { timeoutMs }
      );
      if (!data || typeof data !== 'object') return { matched: false, unavailable: true };
      return data;
    } catch (err) {
      this.knowledgeDisabledUntil = Date.now() + 5 * 60 * 1000;
      this.log?.warn?.('知识库检索不可用，5 分钟内跳过', { error: err?.message });
      return { matched: false, unavailable: true };
    }
  }

  async request(path, { method = 'GET', body, auth = true, timeoutMs = this.timeoutMs } = {}) {
    if (auth && !this.token) await this.fetchToken({ timeoutMs });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (auth) headers.Authorization = `Bearer ${this.token}`;

      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });

      const text = await res.text();
      let json = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        throw new ApiError(`接口返回非 JSON（HTTP ${res.status}）`, { status: res.status });
      }

      if (!res.ok) {
        throw new ApiError(json.message || `HTTP ${res.status}`, {
          status: res.status,
          code: Number(json.code || 0)
        });
      }
      if (json.code !== 0 && json.code !== 200) {
        throw new ApiError(json.message || `业务错误 code=${json.code}`, {
          status: res.status,
          code: Number(json.code || 0)
        });
      }
      return json.data ?? {};
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new ApiError(`请求超时：${path}`, { status: 0 });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 发送文本回复。长文本自动分块，每块独立 client_msg_id 保证幂等。
   * @returns {Promise<{ msg_id?: string, session_id?: string, chunks: number }>}
   */
  async sendMessage({
    sessionId,
    content,
    msgType = 1,
    clientMsgId,
    timeoutMs = this.timeoutMs,
    deadline
  }) {
    const text = String(content ?? '');
    if (!text.trim()) throw new ApiError('回复内容为空');
    const sid = String(sessionId ?? '').trim();
    if (!sid) throw new ApiError('缺少 session_id');

    const chunks = chunkText(text, this.chunkLimit);
    const rawId = clientMsgId ? String(clientMsgId) : '';
    // 预留 -c<N> 后缀空间；服务端限制 client_msg_id 最长 64 字符
    const baseId = rawId.slice(0, 56);
    const usedIds = new Set();
    const makeClientMsgId = (candidate) => {
      let id = candidate.slice(0, 64);
      let suffix = 1;
      while (usedIds.has(id)) {
        const tag = `-${suffix}`;
        id = `${candidate.slice(0, 64 - tag.length)}${tag}`;
        suffix += 1;
      }
      usedIds.add(id);
      return id;
    };

    let first = null;
    for (let i = 0; i < chunks.length; i++) {
      if (Number.isFinite(deadline) && Date.now() >= deadline) {
        const err = new ApiError('已超过回复窗口，停止发送剩余分块', { status: 0 });
        err.windowExpired = true;
        throw err;
      }
      const id = rawId
        ? makeClientMsgId(i === 0 ? (rawId.length <= 64 ? rawId : baseId) : `${baseId}-c${i + 1}`)
        : undefined;
      const chunkTimeoutMs = Number.isFinite(deadline)
        ? Math.max(1, Math.min(timeoutMs, deadline - Date.now()))
        : timeoutMs;
      const data = await this.#sendOnce({
        sessionId: sid,
        content: chunks[i],
        msgType,
        clientMsgId: id,
        timeoutMs: chunkTimeoutMs
      });
      if (!first) first = data;
    }
    return { ...(first || {}), chunks: chunks.length };
  }

  async #sendOnce({ sessionId, content, msgType, clientMsgId, timeoutMs }) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.request('/api/v1/bot/messages', {
          method: 'POST',
          body: {
            session_id: sessionId,
            content,
            msg_type: msgType,
            client_msg_id: clientMsgId
          },
          timeoutMs
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && attempt === 0) {
          this.log?.warn?.('发送遇到 401，刷新 token 后重试', { session_id: maskId(sessionId) });
          this.token = '';
          await this.fetchToken();
          continue;
        }
        throw err;
      }
    }
    throw new ApiError('发送消息失败：重试后仍未成功');
  }

  async transferToHuman(sessionId) {
    const sid = String(sessionId ?? '').trim();
    if (!sid) throw new ApiError('缺少 session_id');
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.request(
          `/api/v1/bot/sessions/${encodeURIComponent(sid)}/transfer`,
          { method: 'POST', body: {} }
        );
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && attempt === 0) {
          this.token = '';
          await this.fetchToken();
          continue;
        }
        throw err;
      }
    }
    throw new ApiError('转人工失败：重试后仍未成功');
  }

  async getMessages(sessionId, { page = 1, pageSize = 20 } = {}) {
    const sid = String(sessionId ?? '').trim();
    if (!sid) throw new ApiError('缺少 session_id');
    const qs = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
    const data = await this.request(
      `/api/v1/bot/sessions/${encodeURIComponent(sid)}/messages?${qs.toString()}`
    );
    return {
      list: Array.isArray(data.list) ? data.list : [],
      total: Number(data.total ?? (Array.isArray(data.list) ? data.list.length : 0))
    };
  }

  /** 健康检查：验证凭证并返回在线状态；token 失效时刷新重试一次。 */
  async ping({ timeoutMs } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.request('/api/v1/bot/ping', { timeoutMs });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && attempt === 0) {
          this.token = '';
          await this.fetchToken();
          continue;
        }
        throw err;
      }
    }
    throw new ApiError('ping 失败：重试后仍未成功');
  }
}
