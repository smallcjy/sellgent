import type { Perception } from './perception.js';

/**
 * 判断 scroll 是否真的移动页面。浏览器在 dispatch 后即返回成功，即使组件滚动容器完全
 * 未移动；若把它当成事实，模型只会对相同 snapshot 反复重试。
 *
 * 这里用元素的视口坐标做轻量前后对比，只承诺“不要谎报成功”，不承诺让所有滚动生效。
 * 无可测 anchor 时返回 unknown，探测失败不能作为页面静止的证据。
 */

/** 用于检测移动的元素视口坐标。 */
interface Point {
  x: number;
  y: number;
}

/** 一次滚动效果观察。 */
export type ScrollEffect =
  | { kind: 'moved'; dx: number; dy: number; before: Point; after: Point }
  | { kind: 'still'; anchor: string }
  | { kind: 'unknown' };

/** 亚像素抖动不视为移动，真实滚动至少跨越一个像素。 */
const MOVED_THRESHOLD = 1;

/** 判断命令是否为需要验证效果的 scroll。 */
export function isScroll(command: readonly string[]): boolean {
  return command[0] === 'scroll';
}

/**
 * 选择能证明滚动生效的 anchor。指定容器时观察其子元素；页面级滚动则使用调用方提供的
 * 稳定 ref，不能使用 body，因为它的 box 不会反映内部滚动容器的位置变化。
 */
export function scrollAnchor(
  command: readonly string[],
  fallbackRef?: string,
): string | undefined {
  const selector = selectorOf(command);
  if (selector) return `${selector} > *`;
  return fallbackRef;
}

/** 提取 scroll 命令携带的 --selector/-s 值。 */
function selectorOf(command: readonly string[]): string | undefined {
  for (let i = 1; i < command.length; i++) {
    const arg = command[i];
    if (arg === '--selector' || arg === '-s') return command[i + 1]?.trim() || undefined;
    if (arg?.startsWith('--selector=')) return arg.slice('--selector='.length).trim() || undefined;
  }
  return undefined;
}

/**
 * 读取 anchor 坐标；无法测量时返回 undefined。probe 失败不是页面静止的证据，
 * 因此必须保留 unknown 结果。
 */
export async function readAnchor(
  perception: Perception,
  anchor: string,
  signal?: AbortSignal,
): Promise<Point | undefined> {
  const observation = await perception.box(anchor, signal);
  return observation;
}

/** 比较两次坐标；任一缺失都表示无法判断。 */
export function compareAnchor(
  before: Point | undefined,
  after: Point | undefined,
  anchor: string,
): ScrollEffect {
  if (!before || !after) return { kind: 'unknown' };

  const dx = after.x - before.x;
  const dy = after.y - before.y;

  if (Math.abs(dx) < MOVED_THRESHOLD && Math.abs(dy) < MOVED_THRESHOLD) {
    return { kind: 'still', anchor };
  }
  return { kind: 'moved', dx, dy, before: { ...before }, after: { ...after } };
}

/**
 * 将滚动测量渲染成可进入 durable progress ledger 的外部事实。
 *
 * @param effect - 滚动前后的视口测量结果。
 * @returns 移动时包含绝对坐标；静止或无法测量时包含下一步建议。
 */
export function renderScrollEffect(effect: ScrollEffect): string {
  if (effect.kind === 'moved') {
    return (
      'The scroll moved the page: the measured anchor changed viewport position from '
      + `(${effect.before.x}, ${effect.before.y}) to (${effect.after.x}, ${effect.after.y}).`
    );
  }
  if (effect.kind === 'unknown') {
    return (
      'The scroll command completed, but page movement could not be measured. '
      + 'Take a fresh snapshot before deciding whether another scroll is needed.'
    );
  }

  return (
    'The scroll command was accepted, but nothing moved: the page is in the same ' +
    'position as before. Scrolling here is handled by the page\'s own code rather ' +
    'than by the browser, so scroll commands are discarded silently. ' +
    'Use ["scrollintoview","@eN"] on the element you are trying to reach — that ' +
    'goes through the page and does move these containers. ' +
    'Do not resend the scroll; it will report success and do nothing again.'
  );
}
