/**
 * 会话级串行 + 全局并发上限。
 *
 * 同一访客连发两条消息时必须按序处理，否则回复会乱序；不同会话之间并行，
 * 但整体并发受控，避免把模型和接口瞬时限流打满。
 */
export class KeyedQueue {
  constructor({ concurrency = 4, maxPending = 500 } = {}) {
    this.concurrency = Math.max(1, Number(concurrency) || 4);
    // 待执行任务上限：消息洪峰时不设上限会让 pending 无界增长，每条都持有
    // 完整消息对象，长时间高水位会吃光内存。
    this.maxPending = Math.max(1, Number(maxPending) || 500);
    this.active = 0;
    this.pending = [];
    this.chains = new Map();
    this.dropped = 0;
  }

  run(key, task) {
    const prev = this.chains.get(key) || Promise.resolve();
    const current = prev.catch(() => {}).then(() => this.schedule(task));
    this.chains.set(key, current);
    // 链尾清理，避免 Map 随会话数无限增长
    current
      .catch(() => {})
      .then(() => {
        if (this.chains.get(key) === current) this.chains.delete(key);
      });
    return current;
  }

  schedule(task) {
    if (this.active >= this.concurrency && this.pending.length >= this.maxPending) {
      this.dropped += 1;
      return Promise.reject(new Error('队列已满，丢弃该条消息'));
    }
    return new Promise((resolve, reject) => {
      const execute = () => {
        this.active += 1;
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            this.active -= 1;
            this.pump();
          });
      };
      if (this.active < this.concurrency) execute();
      else this.pending.push({ execute, cancel: reject });
    });
  }

  pump() {
    while (this.active < this.concurrency && this.pending.length > 0) {
      this.pending.shift().execute();
    }
  }

  /** 丢弃尚未开始的任务；正在执行的轮次不受影响（由 inbound 的 disposed 约束）。 */
  clear(reason = new Error('queue cleared')) {
    const pending = this.pending;
    this.pending = [];
    for (const entry of pending) entry.cancel(reason);
  }

  get status() {
    return {
      active: this.active,
      queued: this.pending.length,
      sessions: this.chains.size,
      dropped: this.dropped
    };
  }
}
