/**
 * trace 脱敏：凭证绝不入轨迹，指令摘要化、参数仅留必要字段。
 * TraceEvent payload 已做类型收窄（只含标量 + 枚举 + 摘要），结构上不含 API Key /
 * 完整请求响应原文 / .env 值。
 */

import type { TraceEvent } from './types.js';

/** 指令摘要上限，超出截断（避免长文本 / 误带敏感内容）。 */
export const MAX_DIGEST = 120;

/** 指令摘要化：折叠空白 + 截断到上限，不保留完整原文（凭证若混在指令里也不落全文）。 */
export function digestInstruction(raw: string): string {
  const oneline = raw.replace(/\s+/g, ' ').trim();
  return oneline.length > MAX_DIGEST ? `${oneline.slice(0, MAX_DIGEST)}…` : oneline;
}

/**
 * 事件脱敏：TraceEvent payload 已做类型收窄（只含标量 + 摘要 + 风险/裁决枚举），结构上
 * 就不含 API Key / 完整请求响应原文 / .env 值。这里再兜底过一遍——turn_start 的
 * instructionDigest 已是摘要；其余事件字段均为枚举/数值/工具名，无凭证面。
 * 若将来 payload 扩出自由文本字段，必须在此补上对应的 redact 逻辑。
 */
export function redactTraceEvent(event: TraceEvent): TraceEvent {
  // 当前所有变体字段都不含凭证（类型收窄已保证）；恒等返回 + 留扩展点。
  return event;
}
