/**
 * Trace 发射器（v0.1.0，实现计划 §4.4）：把「sink + 单调 seq 计数器 + 失败通知」封装成
 * 一个内核内部对象。内核旁路调用点只 `emitter.emit({ type: ... })`，由它补 seq/ts 并走 safeEmit。
 *
 * 这是内核侧唯一构造 TraceEvent 信封的地方——调用点不构造 seq/ts，不直接碰 sink.emit，
 * 「想记 trace」物理上改不了控制流（不变量 3）。
 */

import { safeEmit } from './sinks.js';
import type { TraceEventInput, TraceSink } from './types.js';

export class TraceEmitter {
  private seq = 0;

  constructor(
    private readonly sink: TraceSink,
    private readonly onFailNotice?: (msg: string) => void,
  ) {}

  /** 旁路发射一条事件：补单调 seq + ISO ts，经 safeEmit 吞错发出（fail-safe，NF-1.3）。 */
  emit(input: TraceEventInput): void {
    const event = { ...input, seq: this.seq++, ts: new Date().toISOString() };
    safeEmit(this.sink, event, this.onFailNotice);
  }
}
