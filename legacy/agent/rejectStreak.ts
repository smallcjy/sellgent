/**
 * 拒绝累计 —— 进程内拒绝计数。
 *
 * 内核持有；不持久化、不跨会话。同一意图连续拒绝达阈值 → 回退人工、停派发该意图。
 * 保护用户意志：用户已连续拒绝的意图，LLM 不得借「换参数重发」绕过；
 * 达阈值即停派发、回人工澄清。
 */

export class RejectStreak {
  private counts = new Map<string, number>();

  /** @param threshold 同一意图连续拒绝达此值即回退人工（默认 2，经 config 注入）。 */
  constructor(private readonly threshold: number) {}

  /** 拒绝 / 取消一次 → 计数 +1，返回新计数。 */
  bump(key: string): number {
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return n;
  }

  /** 成功放行 → 该意图清零（打断连续拒绝链）。 */
  reset(key: string): void {
    this.counts.delete(key);
  }

  /** 是否已达阈值、该回退人工（停派发该意图后续写）。 */
  shouldFallback(key: string): boolean {
    return (this.counts.get(key) ?? 0) >= this.threshold;
  }
}
