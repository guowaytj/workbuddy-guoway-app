/**
 * 果唯云 Bot WebSocket 客户端（常驻服务的心脏）。
 *
 * 协议要点：
 *   1. 同一 Bot 只保留最新一条连接，重复连接会互踢 —— 所以本服务必须单实例部署；
 *   2. 建连后首帧发 GET /api/v1/bot/ping，Authorization 带 token，X-Request-ID 必须是 UUID；
 *   3. 服务端每 60s 发 ping 保活，ws 层自动回 pong；
 *   4. 业务通知：{ type:'notify', event:'bot_message_receive', data:{...} }；
 *   5. 授权吊销：event = 'bot_auth_revoked'。
 *
 * 断线策略：指数退避 + 抖动；连续“连上就被踢”判定为多实例占用，熔断停止重连。
 */
import crypto from 'node:crypto';
import { sleep } from './util.mjs';

const MAX_REPLACED_RETRIES = 5;
const AUTH_TIMEOUT_MS = 15000;
// 半开连接看门狗：服务端 60s 的 ping 在 ws 数据层不可见，长时间无任何帧时
// 主动发一次 RPC 存活探测；探测无响应即判定半开，断开走现有重连链路。
const HEALTH_CHECK_INTERVAL_MS = 30000;
const STALE_AFTER_MS = 120000;
const PROBE_TIMEOUT_MS = 15000;

export class BotSocket {
  constructor({
    config,
    api,
    log,
    onMessage,
    onConnect,
    onDisconnect,
    onAuthRevoked,
    onBlocked,
    WebSocketImpl
  }) {
    this.config = config;
    this.api = api;
    this.log = log;
    this.onMessage = onMessage;
    this.onConnect = onConnect;
    this.onDisconnect = onDisconnect;
    this.onAuthRevoked = onAuthRevoked;
    this.onBlocked = onBlocked;
    this.Impl = WebSocketImpl || globalThis.WebSocket;

    this.ws = null;
    this.connected = false;
    this.stopping = false;
    this.loopPromise = null;
    this.runId = 0;
    this.expectedClose = false;
    this.reconnectWake = null;
    this.reconnectDelay = config.guoway.reconnectMinMs;
    this.replacedCount = 0;
    this.lastFrameAt = 0;
    this.healthTimer = null;
    this.probeTimer = null;
    this.probeReqId = null;

    this.stats = {
      connects: 0,
      disconnects: 0,
      messages: 0,
      lastConnectedAt: null,
      lastMessageAt: null,
      lastError: null
    };
  }

  get apiClient() {
    return this.api;
  }

  start() {
    if (this.loopPromise) return this.loopPromise;
    this.stopping = false;
    this.reconnectDelay = this.config.guoway.reconnectMinMs;
    this.replacedCount = 0;
    const runId = ++this.runId;
    const loop = this.#runLoop(runId);
    this.loopPromise = loop;
    loop.then(
      () => {
        if (this.loopPromise === loop) this.loopPromise = null;
      },
      () => {
        if (this.loopPromise === loop) this.loopPromise = null;
      }
    );
    return loop;
  }

  async stop() {
    this.stopping = true;
    this.runId += 1;
    const loop = this.loopPromise;
    this.loopPromise = null;
    this.reconnectWake?.();
    if (this.ws) {
      try {
        this.ws.close(1000, 'service shutdown');
      } catch {
        /* 忽略关闭异常 */
      }
    }
    if (loop) await Promise.race([loop, sleep(3000, { unref: true })]).catch(() => {});
    this.connected = false;
  }

  status() {
    return { connected: this.connected, wsUrl: this.config.guoway.wsUrl, ...this.stats };
  }

  // ------------------------------------------------------------ 主循环

  async #runLoop(runId) {
    while (!this.stopping && runId === this.runId) {
      let result = null;
      try {
        if (!this.api.token) await this.api.fetchToken();
        result = await this.#connectOnce(runId);
      } catch (err) {
        this.stats.lastError = err?.message || String(err);
        if (err?.status === 401 || err?.status === 403) {
          // 凭证错误 / Bot 被禁用：清 token，按退避重试，便于密钥轮换后自愈
          this.api.token = '';
          this.log?.warn?.('Bot 凭证无效或已失效，稍后重试', { status: err.status });
        } else {
          this.log?.warn?.('WebSocket 连接异常，稍后重试', { error: err?.message });
        }
      }
      if (this.stopping || runId !== this.runId) break;

      let delay;
      if (result?.likelyReplaced) {
        this.replacedCount += 1;
        if (this.replacedCount >= MAX_REPLACED_RETRIES) {
          this.log?.error?.('检测到多实例占用同一 Bot，停止重连', {
            attempts: this.replacedCount
          });
          this.stopping = true;
          try {
            this.onBlocked?.('检测到多个实例占用同一 Bot（服务端只保留最新一条连接），已停止自动重连');
          } catch (err) {
            this.log?.warn?.('onBlocked 回调异常', { error: err?.message });
          }
          break;
        }
        // 长退避 + 抖动，避免两个实例形成稳定互踢节奏
        this.reconnectDelay = this.config.guoway.reconnectMaxMs;
        delay = Math.round(this.config.guoway.reconnectMaxMs * (0.8 + Math.random() * 0.4));
        this.log?.warn?.('连接建立后立即被关闭，疑似其他实例占用同一 Bot', {
          delay_ms: delay,
          consecutive: this.replacedCount
        });
      } else {
        this.replacedCount = 0;
        if (result && (result.durationMs >= 5000 || result.hadMessages)) {
          this.reconnectDelay = this.config.guoway.reconnectMinMs;
        }
        delay = this.#nextDelay();
      }
      this.log?.info?.('准备重连', { delay_ms: delay });
      await this.#waitBeforeReconnect(delay);
    }
  }

  #waitBeforeReconnect(ms) {
    return new Promise((resolve) => {
      let settled = false;
      let timer;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (this.reconnectWake === finish) this.reconnectWake = null;
        resolve();
      };
      timer = setTimeout(finish, ms);
      this.reconnectWake = finish;
    });
  }

  #nextDelay() {
    const { reconnectMinMs, reconnectMaxMs } = this.config.guoway;
    const base = Math.min(this.reconnectDelay, reconnectMaxMs);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, reconnectMaxMs);
    return Math.round(base * (0.8 + Math.random() * 0.4));
  }

  // ------------------------------------------------------------ 存活看门狗

  #startHealthcheck(ws) {
    this.#stopHealthcheck();
    this.lastFrameAt = Date.now();
    this.healthTimer = setInterval(() => {
      if (this.stopping || this.ws !== ws || !this.connected) return;
      if (this.probeTimer) {
        // 上一发探测还没回又被扫到：对端已不可信，直接断开重建
        this.log?.warn?.('WebSocket 存活探测持续无响应，断开重建');
        try {
          ws.close(4000, 'stale connection');
        } catch {
          /* 忽略 */
        }
        return;
      }
      if (Date.now() - this.lastFrameAt < STALE_AFTER_MS) return;
      const reqId = crypto.randomUUID();
      this.probeReqId = reqId;
      try {
        ws.send(
          JSON.stringify({
            method: 'GET',
            path: '/api/v1/bot/ping',
            headers: { Authorization: `Bearer ${this.api.token}`, 'X-Request-ID': reqId }
          })
        );
      } catch {
        this.probeReqId = null;
        try {
          ws.close(4000, 'stale connection');
        } catch {
          /* 忽略 */
        }
        return;
      }
      this.probeTimer = setTimeout(() => {
        this.log?.warn?.('WebSocket 存活探测无响应，断开重建');
        try {
          ws.close(4000, 'probe timeout');
        } catch {
          /* 忽略 */
        }
      }, PROBE_TIMEOUT_MS);
      this.probeTimer.unref?.();
    }, HEALTH_CHECK_INTERVAL_MS);
    this.healthTimer.unref?.();
  }

  #stopHealthcheck() {
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.healthTimer = null;
    this.probeTimer = null;
    this.probeReqId = null;
  }

  // ------------------------------------------------------------ 单次连接

  async #connectOnce(runId) {
    if (this.stopping || runId !== this.runId) return null;
    this.expectedClose = false;

    const ws = new this.Impl(this.config.guoway.wsUrl);
    this.ws = ws;
    let wasConnected = false;
    const messagesBefore = this.stats.messages;
    let expectedClose = false;

    const closed = new Promise((resolve) => {
      ws.addEventListener('close', (ev) => {
        if (this.ws === ws) {
          this.#stopHealthcheck();
          expectedClose = this.expectedClose;
          this.expectedClose = false;
          this.ws = null;
          this.connected = false;
          this.stats.disconnects += 1;
          if (wasConnected) {
            try {
              this.onDisconnect?.({ code: ev?.code, reason: String(ev?.reason || '') });
            } catch (err) {
              this.log?.warn?.('onDisconnect 回调异常', { error: err?.message });
            }
          }
        }
        this.log?.info?.('WebSocket 已断开', { code: ev?.code, reason: String(ev?.reason || '') });
        resolve();
      });
    });

    const auth = new Promise((resolve, reject) => {
      const authReqId = crypto.randomUUID();
      let settled = false;
      const timer = setTimeout(() => fail(new Error('WebSocket 认证超时')), AUTH_TIMEOUT_MS);

      const succeed = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      ws.addEventListener('open', () => {
        try {
          ws.send(
            JSON.stringify({
              method: 'GET',
              path: '/api/v1/bot/ping',
              headers: {
                Authorization: `Bearer ${this.api.token}`,
                'X-Request-ID': authReqId
              }
            })
          );
        } catch (err) {
          fail(err);
        }
      });

      ws.addEventListener('message', (ev) => {
        this.#onFrame(ev, { authReqId, succeed, fail, runId });
      });

      ws.addEventListener('error', (ev) => {
        const message = ev?.error?.message || ev?.message || 'WebSocket 错误';
        this.stats.lastError = message;
        if (!settled) fail(new Error(message));
        else this.log?.warn?.('WebSocket 异常', { error: message });
      });

      ws.addEventListener('close', (ev) => {
        if (!settled) fail(new Error(`WebSocket 在认证前关闭（code=${ev?.code}）`));
      });
    });

    try {
      await auth;
    } catch (err) {
      try {
        ws.close(1000, 'auth failed');
      } catch {
        /* 忽略 */
      }
      await closed;
      throw err;
    }

    if (this.stopping || runId !== this.runId || this.expectedClose) {
      try {
        ws.close(1000, 'service shutdown');
      } catch {
        /* 忽略 */
      }
      await closed;
      return { durationMs: 0, hadMessages: false, likelyReplaced: false };
    }

    wasConnected = true;
    this.connected = true;
    const connectedAt = Date.now();
    this.stats.connects += 1;
    this.stats.lastConnectedAt = new Date().toISOString();
    this.stats.lastError = null;
    this.#startHealthcheck(ws);
    this.log?.info?.('WebSocket 已认证', { ws_url: this.config.guoway.wsUrl });
    try {
      this.onConnect?.();
    } catch (err) {
      this.log?.warn?.('onConnect 回调异常', { error: err?.message });
    }

    await closed;

    const durationMs = Date.now() - connectedAt;
    const hadMessages = this.stats.messages > messagesBefore;
    return {
      durationMs,
      hadMessages,
      likelyReplaced: durationMs < 5000 && !hadMessages && !expectedClose
    };
  }

  #onFrame(ev, { authReqId, succeed, fail, runId }) {
    const raw = ev?.data;
    // 任何入站帧都证明链路是活的，喂给看门狗
    this.lastFrameAt = Date.now();
    if (typeof raw !== 'string') {
      // 兼容 Blob/ArrayBuffer 形态的实现
      if (raw && typeof raw.text === 'function') {
        raw.text().then((text) => this.#onFrame({ data: text }, { authReqId, succeed, fail, runId }));
      }
      return;
    }

    let frame;
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }

    if (frame.type === 'resp') {
      const reqId = frame.headers?.['X-Request-ID'];
      if (this.probeReqId && reqId === this.probeReqId) {
        // 存活探测得到回应，连接确认健康
        if (this.probeTimer) clearTimeout(this.probeTimer);
        this.probeTimer = null;
        this.probeReqId = null;
        return;
      }
      if (reqId !== authReqId) return;
      const code = Number(frame.headers?.['X-Code'] ?? 0);
      if (code === 0 || code === 200) succeed();
      else fail(Object.assign(new Error(`WebSocket 认证失败：${frame.headers?.['X-Msg'] || code}`), { status: code || 401 }));
      return;
    }

    if (frame.type !== 'notify') return;
    if (this.stopping || runId !== this.runId) return;

    if (frame.event === 'bot_auth_revoked') {
      this.log?.warn?.('Bot 授权已被吊销（禁用/删除/重置密钥）');
      try {
        this.onAuthRevoked?.();
      } catch (err) {
        this.log?.warn?.('onAuthRevoked 回调异常', { error: err?.message });
      }
      this.api.token = '';
      this.expectedClose = true;
      try {
        this.ws?.close(1000, 'auth revoked');
      } catch {
        /* 忽略 */
      }
      return;
    }

    if (frame.event !== 'bot_message_receive') {
      this.log?.debug?.('忽略通知事件', { event: frame.event });
      return;
    }

    this.stats.messages += 1;
    this.stats.lastMessageAt = new Date().toISOString();
    try {
      this.onMessage?.(frame.data || {});
    } catch (err) {
      this.log?.error?.('消息处理回调异常', { error: err?.message });
    }
  }
}
