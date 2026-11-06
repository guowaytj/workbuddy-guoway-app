/**
 * 结构化日志：stdout 输出单行 JSON（便于容器日志采集），字段自动脱敏。
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

function scrub(fields) {
  if (!fields || typeof fields !== 'object') return undefined;
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    if (/secret|token|authorization|password|apikey|api_key/i.test(key)) {
      out[key] = '***';
    } else if (value instanceof Error) {
      out[key] = { message: value.message, status: value.status, code: value.code };
    } else if (typeof value === 'bigint') {
      out[key] = value.toString();
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function createLogger({ level = 'info', sink = process.stdout } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;

  const write = (lvl, message, fields) => {
    if (LEVELS[lvl] < threshold) return;
    const record = { ts: new Date().toISOString(), level: lvl, msg: message };
    const extra = scrub(fields);
    if (extra) Object.assign(record, extra);
    sink.write(`${JSON.stringify(record)}\n`);
  };

  return {
    level,
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields)
  };
}
