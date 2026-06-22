/**
 * 内置 trace sink + fail-safe 包装（v0.1.0，实现计划 §4.1）。
 *
 * MemoryTraceSink（数组收集，测试断言用）；NoopTraceSink 在 types.ts。
 * safeEmit 是内核所有旁路 emit 的唯一通路——保证「想记 trace」永远改不了控制流（不变量 3）。
 */

import { redactTraceEvent } from './redact.js';
import type { TraceEvent, TraceSink } from './types.js';

export { NoopTraceSink } from './types.js';

/** 默认/测试用：内存收集，便于断言事件序列（NF-4.1 / NF-5.1）。 */
export class MemoryTraceSink implements TraceSink {
  readonly events: TraceEvent[] = [];
  emit(event: TraceEvent): void {
    // 脱敏是 sink 内部职责（trace study 脱敏结论）；调用点不负责脱敏。
    this.events.push(redactTraceEvent(event));
  }
}

/**
 * fail-safe emit 包装（不变量 3，核心红线 NF-1.3）：sink.emit 抛错被吞，绝不冒泡、绝不改裁决。
 * 仿 openclaw best-effort try{}catch{}（runtime.ts:108-110）+ claude-code logError 内吞错（log.ts:158-189）。
 * 内核所有旁路 emit 都走 safeEmit，不直接调 sink.emit——观测失败时控制流零感知。
 */
export function safeEmit(
  sink: TraceSink,
  event: TraceEvent,
  onFailNotice?: (msg: string) => void,
): void {
  try {
    sink.emit(event);
  } catch {
    // 只记不阻断，绝不 fail-open（绝不因 emit 失败改变任何裁决 / 放行任何本应拦截的写）。
    try {
      onFailNotice?.('trace sink failed; continuing.');
    } catch {
      // notice 自身也抛错时静默——观测失败的兜底通知也绝不污染控制流。
    }
  }
}
