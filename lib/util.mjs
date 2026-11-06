/**
 * 通用小工具：字符串取值、脱敏、目标规范化、文本分块。
 * 与 app/lib/util.mjs 保持同一份协议约定，改动需两边同步。
 */

export function pickString(value, fallback = '') {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

export function pickInteger(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 只保留首尾各 4 位，用于日志和面板展示 bot_id / session_id。 */
export function maskId(id) {
  const s = String(id ?? '');
  if (s.length <= 10) return s;
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/**
 * 会话目标规范化：兼容 `guoway:<id>` / `session:<id>` / `guoway-kf:<id>` 写法。
 * 模型经常从上下文里抄带前缀的 ID，这里统一剥掉。
 */
export function normalizeTarget(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^(guoway|guoway-kf|session):/i, '')
    .trim();
}

/**
 * 按码点数切分长文本，优先在换行处断开，避免超过平台单条消息限制。
 * 必须基于码点（Array.from）而不是 UTF-16 码元索引：直接 slice 会把
 * Emoji/生僻字的代理对切成两半，下游收到乱码半字符。
 */
export function chunkText(text, limit = 2000) {
  let chars = Array.from(String(text ?? ''));
  const size = Math.max(200, Number(limit) || 2000);
  if (!chars.length) return [];
  if (chars.length <= size) return [chars.join('')];

  const chunks = [];
  while (chars.length > size) {
    let cut = -1;
    for (let i = Math.min(size, chars.length - 1); i >= Math.floor(size / 2); i--) {
      if (chars[i] === '\n') {
        cut = i + 1;
        break;
      }
    }
    if (cut < 0) cut = size;
    const piece = chars.slice(0, cut).join('').trimEnd();
    if (piece) chunks.push(piece);
    chars = chars.slice(cut);
    while (chars.length && chars[0] === '\n') chars = chars.slice(1);
  }
  const tail = chars.join('').trim();
  if (tail) chunks.push(tail);
  return chunks;
}

export function sleep(ms, { unref = false } = {}) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (unref) timer.unref?.();
  });
}
