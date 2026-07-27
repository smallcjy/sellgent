/**
 * 只读 trace 旁路类型。
 *
 * 封闭 discriminated union，每个事件类型强类型 payload，core 定义、循环只认类型。
 * `TraceSink.emit` 返回 void、严禁影响控制流。
 */

/** agent 循环的终止原因（trace 侧独立声明避免跨层耦合）。 */
export type StopReason = 'completed' | 'max_rounds' | 'error' | 'aborted';

/** 所有 trace 事件的共有信封字段：seq 单调序号 + ts。 */
interface TraceEnvelope {
  /** 进程内单调递增序号（事件顺序可重建）。 */
  seq: number;
  /** ISO 时间戳。 */
  ts: string;
}

/**
 * 封闭 union：每变体强类型 payload，编译期穷尽。
 * payload 字段做类型收窄——只放标量 + 摘要，绝不放完整请求/响应原文。
 */
export type TraceEvent =
  | (TraceEnvelope & { type: 'turn_start'; instructionDigest: string }) // 指令仅摘要（脱敏）
  | (TraceEnvelope & {
      type: 'llm_call';
      round: number;
      trimmed: boolean;
      retried: boolean;
    })
  | (TraceEnvelope & {
      type: 'tool_dispatch';
      toolName: string;
      kind: 'read' | 'write' | 'page_write';
    })
  | (TraceEnvelope & {
      type: 'gate_decision';
      toolName: string;
      effectiveRisk: 'low' | 'medium' | 'high';
      decision: 'auto_approve' | 'confirm' | 'double_confirm' | 'deny';
      sensitive: boolean;
      executed: boolean; // 最终是否落地（放行结果）
    })
  | (TraceEnvelope & { type: 'turn_stop'; stopReason: StopReason })
  | (TraceEnvelope & {
      type: 'browser_session';
      sessionId: string;
      state: import('../browser/sessionTypes.js').BrowserSessionState;
      reason?: string;
    })
  | (TraceEnvelope & {
      type: 'human_intervention';
      runId: string;
      event: 'waiting' | 'resume_requested' | 'resuming' | 'resumed' | 'waiting_again' | 'resume_failed' | 'cancelled';
      reason?: string;
    })
  | (TraceEnvelope & {
      type: 'browser_action_terminal';
      actionId: string;
      status: 'executed' | 'cancelled' | 'stale' | 'replan_required' | 'failed' | 'unknown' | 'blocked';
    })
  | (TraceEnvelope & {
      type: 'skill_authoring';
      authoringId: string;
      event: import('../logging/operationLog.js').SkillAuthoringEventName;
      candidateRevision?: number;
      validationRunId?: string;
      actionId?: string;
      targetReviewId?: string;
      saveDecisionId?: string;
    })
  | (TraceEnvelope & {
      type: 'rollback_summary';
      rolledback: number;
      cancelled: number;
      failed: number;
      skipped: number;
    });

/** TraceEvent 去掉信封字段后的载荷（emit 前由内核补 seq/ts，调用点不构造信封）。 */
export type TraceEventInput =
  | { type: 'turn_start'; instructionDigest: string }
  | { type: 'llm_call'; round: number; trimmed: boolean; retried: boolean }
  | { type: 'tool_dispatch'; toolName: string; kind: 'read' | 'write' | 'page_write' }
  | {
      type: 'gate_decision';
      toolName: string;
      effectiveRisk: 'low' | 'medium' | 'high';
      decision: 'auto_approve' | 'confirm' | 'double_confirm' | 'deny';
      sensitive: boolean;
      executed: boolean;
    }
  | { type: 'turn_stop'; stopReason: StopReason }
  | { type: 'browser_session'; sessionId: string; state: import('../browser/sessionTypes.js').BrowserSessionState; reason?: string }
  | { type: 'human_intervention'; runId: string; event: 'waiting' | 'resume_requested' | 'resuming' | 'resumed' | 'waiting_again' | 'resume_failed' | 'cancelled'; reason?: string }
  | { type: 'browser_action_terminal'; actionId: string; status: 'executed' | 'cancelled' | 'stale' | 'replan_required' | 'failed' | 'unknown' | 'blocked' }
  | { type: 'skill_authoring'; authoringId: string; event: import('../logging/operationLog.js').SkillAuthoringEventName; candidateRevision?: number; validationRunId?: string; actionId?: string; targetReviewId?: string; saveDecisionId?: string }
  | {
      type: 'rollback_summary';
      rolledback: number;
      cancelled: number;
      failed: number;
      skipped: number;
    };

/**
 * trace sink 接口：emit 同步、无返回值。返回值绝不允许影响调用方——
 * sink 不得影响控制流。
 */
export interface TraceSink {
  emit(event: TraceEvent): void;
}

/**
 * 关闭时用：什么都不做，控制流与开启时完全一致。
 * 内核字段恒非空 TraceSink，调用点写 sink.emit(...) 不用 ?.。
 * 定义在 types.ts 而非 sinks.ts，便于内核引用一个无依赖的关闭语义常量。
 */
export class NoopTraceSink implements TraceSink {
  emit(_event: TraceEvent): void {
    // intentionally empty: trace disabled ⇒ zero observable side effect
  }
}
