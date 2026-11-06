/**
 * 入站护栏：去重、转人工关键词、注入拦截、限流。
 * 这些都是“不经模型就能判定”的规则，放在模型前面既省钱也防注入。
 */

/** 去重表：服务端重推同一 msg_id 时不要重复回复。 */
export function createDedup({ ttlMs = 10 * 60 * 1000, max = 5000 } = {}) {
  const seen = new Map();
  return {
    isDuplicate(id) {
      const key = String(id || '');
      if (!key) return false;
      const now = Date.now();
      const hit = seen.get(key);
      if (hit && now - hit < ttlMs) return true;
      seen.set(key, now);
      // 惰性清理，避免长跑进程无界增长
      if (seen.size > max) {
        for (const [k, ts] of seen) {
          if (now - ts > ttlMs) seen.delete(k);
          if (seen.size <= max) break;
        }
        if (seen.size > max) seen.delete(seen.keys().next().value);
      }
      return false;
    },
    remove(id) {
      seen.delete(String(id || ''));
    },
    get size() {
      return seen.size;
    }
  };
}

export function matchTransferKeyword(text, keywords = []) {
  if (!keywords?.length) return '';
  const lower = String(text || '').toLowerCase();
  return keywords.find((keyword) => keyword && lower.includes(keyword.toLowerCase())) || '';
}

const GREETING_PATTERNS = [
  /^(你好|您好|在吗|在么|有人吗|哈喽|嗨|hi|hello|hey)[\s!！。.~～?？]*$/i
];

/**
 * 纯问候（不含任何实质问题）：这类消息不进模型，直接用欢迎语秒回。
 * “你好，怎么收费”不算问候，会正常走知识库/模型。
 */
export function isGreeting(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 12) return false;
  return GREETING_PATTERNS.some((pattern) => pattern.test(value));
}

/** 命中注入/越权指令特征：只回固定话术，不把内容交给模型。 */
export function inspectText(text, patterns = []) {
  const lower = String(text || '').toLowerCase();
  // 中文子串匹配最容易被插入空格绕过，额外做一轮“去空白归一化”后再比。
  // 这仍只是廉价过滤器，真正的防线是命中后不进模型 + system prompt 约束。
  const compact = lower.replace(/\s+/g, '');
  for (const pattern of patterns) {
    const p = String(pattern || '').toLowerCase().trim();
    if (!p) continue;
    if (lower.includes(p) || compact.includes(p.replace(/\s+/g, ''))) {
      return { blocked: true, rule: pattern };
    }
  }
  return { blocked: false, rule: '' };
}

/** 滑动窗口限流：同一会话 60s 内最多 N 条进入处理流程。 */
export function createRateLimiter({ windowMs = 60000, max = 8 } = {}) {
  const buckets = new Map();
  return {
    allow(key) {
      const now = Date.now();
      const list = (buckets.get(key) || []).filter((ts) => now - ts < windowMs);
      if (list.length >= max) {
        buckets.set(key, list);
        return false;
      }
      list.push(now);
      buckets.set(key, list);
      if (buckets.size > 2000) {
        for (const [k, v] of buckets) {
          if (!v.length || now - v[v.length - 1] > windowMs) buckets.delete(k);
        }
      }
      return true;
    }
  };
}

/** 只有机器人阶段、且是文本类消息才由 Bot 接管。 */
export function shouldHandle(data) {
  const serveStatus = Number(data?.serve_status ?? 0);
  const serveType = Number(data?.serve_type ?? 0);
  return serveStatus === 0 && serveType !== 2;
}
