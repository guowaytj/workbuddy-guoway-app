/**
 * 入站处理：把访客消息变成一次「有预算的应答」。
 *
 * 最关键的一条约束：服务端只等 60s，超时就回退内置机器人。因此每个环节都必须
 * 在预算内，宁可早一点降级（发兜底话术 + 转人工），也不能让两道答案同时到达访客。
 */
import {
  createDedup,
  createRateLimiter,
  inspectText,
  isGreeting,
  matchTransferKeyword,
  shouldHandle
} from './guard.mjs';
import crypto from 'node:crypto';
import { maskId } from './util.mjs';

const MIN_SEND_WINDOW_MS = 1500;

function withDeadline(promise, ms, label, onTimeout) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      // 超窗后取消在飞的模型请求，避免白烧 token 和占用上游额度
      try {
        onTimeout?.();
      } catch {
        /* 忽略 */
      }
      reject(Object.assign(new Error(`${label}超出回复预算`), { timedOut: true }));
    }, Math.max(1, ms));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export function createInbound({ config, api, agent, queue, sessions, logger }) {
  const dedup = createDedup();
  const limiter = createRateLimiter({
    windowMs: config.behavior.rateLimitWindowMs,
    max: config.behavior.rateLimitMax
  });

  let disposed = false;
  let tenantCache = null;
  let tenantFetchedAt = 0;
  let tenantInflight = null;
  const TENANT_TTL_MS = 10 * 60 * 1000;

  const stats = {
    received: 0,
    replied: 0,
    expired: 0,
    failed: 0,
    transferred: 0,
    ignored: 0,
    duplicates: 0,
    blocked: 0,
    filtered: 0,
    knowledge: 0,
    llm: 0,
    greeting: 0
  };

  async function getTenant() {
    // 企业资料会变（改名、换欢迎语），所以按 TTL 重取而不是永久缓存。
    // TTL 到期的瞬间可能有多个会话并发进来，单飞互斥避免穿透式重复拉取。
    if (tenantCache && Date.now() - tenantFetchedAt < TENANT_TTL_MS) return tenantCache;
    if (!tenantInflight) {
      tenantInflight = api
        .ensureTenant()
        .catch(() => null)
        .then((tenant) => {
          tenantCache = tenant || null;
          tenantFetchedAt = Date.now();
          return tenantCache;
        })
        .finally(() => {
          tenantInflight = null;
        });
    }
    return tenantInflight;
  }

  async function transfer(sessionId, reason) {
    try {
      await api.transferToHuman(sessionId);
      stats.transferred += 1;
      sessions.upsert(sessionId, { state: 'transferred' });
      logger.info('已转人工', { session_id: maskId(sessionId), reason });
    } catch (err) {
      stats.failed += 1;
      logger.error('转人工失败', { session_id: maskId(sessionId), reason, error: err?.message });
    }
  }

  /**
   * 统一出站。client_msg_id 直接用访客的 msg_id：
   * 网络重试或服务端重推都不会给访客发两遍。
   */
  async function send(sessionId, msgId, content, hardDeadline) {
    if (disposed) throw new Error('inbound disposed');
    if (Date.now() > hardDeadline - MIN_SEND_WINDOW_MS) {
      stats.expired += 1;
      logger.warn('剩余窗口不足，放弃发送', { session_id: maskId(sessionId) });
      return false;
    }
    const result = await api.sendMessage({
      sessionId,
      content,
      clientMsgId: msgId,
      deadline: hardDeadline
    });
    stats.replied += 1;
    sessions.upsert(sessionId, {
      state: 'replied',
      lastReplyAt: Date.now(),
      lastReplyPreview: String(content).slice(0, 80)
    });
    logger.info('已回复访客', {
      session_id: maskId(sessionId),
      chunks: result?.chunks ?? 1,
      reply_len: String(content).length
    });
    return true;
  }

  async function processMessage(data, { deadline, hardDeadline }) {
    if (disposed) return;

    const msgId = String(data?.msg_id || '');
    const sessionId = String(data?.session_id || '');

    if (!shouldHandle(data)) {
      stats.filtered += 1;
      sessions.upsert(sessionId, { state: 'ignored' });
      logger.debug('非机器人阶段消息已忽略', {
        session_id: maskId(sessionId),
        serve_status: data?.serve_status,
        serve_type: data?.serve_type
      });
      return;
    }

    stats.received += 1;
    const msgType = Number(data?.msg_type || 1);
    const text = String(data?.content || '').trim();
    const visitorName = String(data?.visitor_name || '访客');
    const visitorId = String(data?.visitor_id || '');

    const existing = sessions.get(sessionId);
    sessions.upsert(sessionId, {
      visitorName,
      visitorId,
      lastText: text.slice(0, 120),
      msgCount: (existing?.msgCount || 0) + 1,
      state: 'pending'
    });

    // 图片/文件等非文本：给出提示，按配置决定是否直接转人工
    if (msgType !== 1 && msgType !== 6) {
      await send(sessionId, msgId, config.messages.unsupported, hardDeadline).catch(() => {});
      if (config.behavior.transferOnUnsupported) await transfer(sessionId, 'unsupported_message');
      return;
    }

    if (!text) {
      stats.ignored += 1;
      return;
    }

    const keyword = matchTransferKeyword(text, config.behavior.transferKeywords);
    if (keyword) {
      await transfer(sessionId, `keyword:${keyword}`);
      return;
    }

    // 注入/越权类指令：不交给模型，只回固定话术
    const verdict = inspectText(text, config.behavior.blockPatterns);
    if (verdict.blocked) {
      stats.blocked += 1;
      logger.warn('访客消息命中拦截规则，未进入模型', {
        session_id: maskId(sessionId),
        rule: verdict.rule
      });
      await send(sessionId, msgId, config.messages.blocked, hardDeadline).catch(() => {});
      return;
    }

    // 限流按访客维度：只按 sessionId 时限流键可被“多开会话”绕过
    if (!limiter.allow(visitorId || sessionId)) {
      logger.warn('访客消息触发限流', { session_id: maskId(sessionId) });
      await send(sessionId, msgId, config.messages.rateLimited, hardDeadline).catch(() => {});
      return;
    }

    const tenant = await getTenant();

    // 纯问候秒回：不查知识库、不进模型，避免开场就撞窗口
    if (isGreeting(text) && tenant?.welcome_message) {
      stats.greeting += 1;
      await send(sessionId, msgId, tenant.welcome_message, hardDeadline).catch(() => {});
      return;
    }

    const knowledge = await api.searchKnowledge(text);
    if (knowledge?.matched) stats.knowledge += 1;

    let answer = null;
    const replyAbort = new AbortController();
    try {
      answer = await withDeadline(
        agent.reply({
          sessionId,
          text,
          tenant,
          knowledge,
          deadline,
          signal: replyAbort.signal
        }),
        deadline - Date.now(),
        '应答',
        () => replyAbort.abort()
      );
    } catch (err) {
      if (err?.timedOut) {
        stats.expired += 1;
        logger.warn('应答超时，走兜底', { session_id: maskId(sessionId) });
      } else {
        stats.failed += 1;
        logger.error('应答异常', { session_id: maskId(sessionId), error: err?.message });
      }
    }

    if (!answer?.text) {
      const remaining = hardDeadline - Date.now();
      if (remaining > 3000) {
        await send(sessionId, msgId, config.messages.fallback, hardDeadline).catch(() => {});
      }
      if (config.behavior.transferOnTimeout) await transfer(sessionId, 'no_answer');
      return;
    }

    if (answer.source === 'llm') stats.llm += 1;
    await send(sessionId, msgId, answer.text, hardDeadline);
  }

  return {
    handle(data) {
      if (disposed) return;
      const msgId = String(data?.msg_id || '');
      const sessionId = String(data?.session_id || '');
      if (!msgId || !sessionId) {
        stats.ignored += 1;
        logger.warn('收到缺少 msg_id/session_id 的事件，已忽略');
        return;
      }
      if (dedup.isDuplicate(msgId)) {
        stats.duplicates += 1;
        logger.info('重复推送已忽略', { msg_id: maskId(msgId) });
        return;
      }

      // 预算从消息到达开始算，排队时间同样消耗窗口
      const now = Date.now();
      const deadline = now + config.reply.budgetMs;
      const hardDeadline = now + config.reply.hardWindowMs;

      queue
        .run(sessionId, () => processMessage(data, { deadline, hardDeadline }))
        .catch((err) => {
          if (disposed) return;
          // 回滚去重标记，允许服务端重推后重新处理
          dedup.remove(msgId);
          stats.failed += 1;
          logger.error('处理访客消息失败', {
            session_id: maskId(sessionId),
            msg_id: maskId(msgId),
            error: err?.message
          });
        });
    },

    /** 手动从看板回复：走同一条出站链路，但不算自动应答指标 */
    async sendManual(sessionId, content) {
      // 幂等 ID 必须带随机后缀：只有毫秒时间戳时，同一毫秒的两次手动回复
      // 会撞出相同 client_msg_id，第二条被服务端幂等机制静默吞掉。
      const clientMsgId = `manual-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
      const result = await api.sendMessage({
        sessionId,
        content,
        clientMsgId
      });
      sessions.upsert(sessionId, {
        state: 'manual',
        lastReplyAt: Date.now(),
        lastReplyPreview: String(content).slice(0, 80)
      });
      return result;
    },

    transferManual(sessionId, reason = 'manual') {
      return transfer(sessionId, reason);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      queue.clear(new Error('inbound disposed'));
    },

    snapshot() {
      return { ...stats, queue: queue.status, sessions: sessions.size, dedup: dedup.size };
    }
  };
}
