/**
 * 放行策略（v0.0.6，实现计划 §4.1）—— 可注入的纯裁决函数。
 *
 * 契约定在 core（Policy 接口 + 内置实例），实例由上层经 AgentDeps / RollbackDeps 注入。
 * 仿 openclaw beforeToolCall hook：循环只认接口，不认具体实现——切策略不改循环代码（NF-6.3）。
 *
 * 关键不变量：策略只能在「硬门允许范围内」放松；策略对硬门覆盖项返回的 auto_approve
 * 会被 gateDecision 后置改写为 double_confirm（不变量 2 / 3）。策略本身永远削弱不了硬门。
 */

import type { Decision, PolicyContext } from './types.js';

export interface Policy {
  /** 纯裁决函数：输入上下文，输出四态决定。无副作用、可单测。 */
  decide(ctx: PolicyContext): Decision;
}

/**
 * 默认策略（保守）：
 * - low → 由 lowAutoApprove 决定 auto_approve（受信场景免确认）或 confirm（保守默认）；
 * - medium → confirm（单次 y/N，等价 v0.0.1 行为）；
 * - high → double_confirm（二次确认）。
 */
export function makeDefaultPolicy(lowAutoApprove: boolean): Policy {
  return {
    decide({ effectiveRisk }): Decision {
      switch (effectiveRisk) {
        case 'low':
          return lowAutoApprove ? 'auto_approve' : 'confirm';
        case 'medium':
          return 'confirm';
        case 'high':
          return 'double_confirm';
        default:
          return 'double_confirm'; // fail-closed：未知档兜底人工
      }
    },
  };
}

/**
 * 宽松策略（受信环境示例）：low / medium 免确认、high 仍 confirm。
 * 注意：它对硬门覆盖项返回的 auto_approve 会被 gateDecision 后置改写为 double_confirm
 * （不变量 2）——既是「受信环境」示例，又是验收 4/5 的测试载体（证明硬门打不穿任何策略）。
 */
export function makeLenientPolicy(): Policy {
  return {
    decide({ effectiveRisk }): Decision {
      return effectiveRisk === 'high' ? 'confirm' : 'auto_approve';
    },
  };
}
