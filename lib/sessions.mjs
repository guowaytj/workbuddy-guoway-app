/**
 * 会话台账：只服务于看板，保留最近 N 个会话的轻量摘要（不存消息正文全文）。
 * 纯内存，进程重启即清空——历史消息请走 Bot HTTP 接口按需拉取。
 */
export function createSessionStore({ limit = 200 } = {}) {
  const map = new Map();

  function upsert(sessionId, patch = {}) {
    const key = String(sessionId || '');
    if (!key) return null;
    const now = Date.now();
    const prev = map.get(key) || {
      sessionId: key,
      visitorName: '',
      visitorId: '',
      firstAt: now,
      msgCount: 0,
      state: 'idle',
      lastReplyAt: null,
      lastReplyPreview: ''
    };
    // 先删再写，让 Map 的插入顺序等价于最近活跃顺序
    map.delete(key);
    const next = { ...prev, ...patch, sessionId: key, lastAt: now };
    map.set(key, next);
    if (map.size > limit) map.delete(map.keys().next().value);
    return next;
  }

  return {
    upsert,
    get(sessionId) {
      return map.get(String(sessionId || '')) || null;
    },
    list(count = 50) {
      return [...map.values()]
        .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))
        .slice(0, Math.max(1, count));
    },
    get size() {
      return map.size;
    }
  };
}
