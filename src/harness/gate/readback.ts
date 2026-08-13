import type { ElementState, Perception } from '../perception/perception.js';

/**
 * 为 Gate 提供统一的写前/写后页面读回。值类与状态类写入使用不同探测方式；无法读取表示
 * “未核实”而非失败，不能用命令自身的成功响应替代页面事实。
 */

/** 效果可通过 `get value` 读取的写入动词。 */
const VALUE_VERBS = new Set(['fill', 'type', 'select', 'clear']);

/**
 * 效果体现为元素状态的动词。`press` 不携带稳定目标，无法建立前后状态配对，因此刻意排除。
 */
const STATE_VERBS = new Set(['click', 'check', 'uncheck']);

export interface Readback {
  /** false 表示该动词无单一可读值，或探测未获得事实。 */
  attempted: boolean;
  value?: unknown;
}

/**
 * 读取写入目标的当前值。探测失败返回 `attempted: false`，空字符串只表示确实读到空值。
 */
export async function readbackTarget(
  perception: Perception,
  command: readonly string[],
  signal?: AbortSignal,
): Promise<Readback> {
  const verb = command[0];
  const target = command[1];

  if (!verb || !target || !VALUE_VERBS.has(verb)) return { attempted: false };

  try {
    const observation = await perception.value(target, signal);
    if (observation.exitCode !== 0 && observation.exitCode !== null) {
      return { attempted: false };
    }
    return { attempted: true, value: observation.text };
  } catch {
    // 探测不可用不构成页面失败证据。
    return { attempted: false };
  }
}

/** 状态类写入目标的可观察结果。 */
export interface StateReadback {
  /** false 表示该动词无可读状态，或探测未获得事实。 */
  attempted: boolean;
  state?: ElementState;
}

/**
 * 读取 click 类动词目标的状态，且绝不创建 snapshot：snapshot 会重新绑定 ref，破坏同批后续
 * 调用。普通按钮等无可命名状态的目标返回未核实，而不是伪造“状态未变化”的失败。
 */
export async function readbackState(
  perception: Perception,
  command: readonly string[],
  role: string | undefined,
  signal?: AbortSignal,
): Promise<StateReadback> {
  const verb = command[0];
  const target = command[1];

  if (!verb || !target || !STATE_VERBS.has(verb)) return { attempted: false };

  try {
    const state = await perception.state(target, role, signal);
    return state ? { attempted: true, state } : { attempted: false };
  } catch {
    return { attempted: false };
  }
}
