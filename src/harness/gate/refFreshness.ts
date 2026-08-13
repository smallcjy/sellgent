/**
 * ref 新鲜度约束：写入只有在目标仍是模型选择时看到的元素时才能执行。
 *
 * 这里防止的是 DOM 重排后旧 ref 静默指向另一个元素；这种误写可能正常退出并成功回读，
 * 后续 judge 无法发现写错位置。比较元素身份而非整页 hash，可允许页面其他区域正常变化。
 * 页面不可读时不臆断目标已移动，只对实际观察到的身份冲突 fail-closed。
 */

import type { Perception, RefIdentity } from '../perception/perception.js';
import { debugLog } from '../../runtime/logging/debug.js';

export type FreshnessResult =
  | { fresh: true }
  | { fresh: false; reason: string };

/** 模型使用的 ref 形式：@e4 或 e4。 */
const REF_PATTERN = /^@?(e\d+)$/;

/**
 * 只覆盖向目标写值且不会重组 DOM 的 verb，同时限定 batch 可包含的命令。click 用于展开
 * 菜单等页面探索，正是 ref 最容易变化的阶段；将其纳入会导致正常探索被频繁误拒绝。
 */
export const VALUE_WRITING_VERBS = new Set(['fill', 'type', 'select', 'clear', 'upload']);

/** 模型选择目标时看到的身份；每次模型读取 snapshot 时整体记录，写入时查询。 */
export class RefWitness {
  private seen = new Map<string, RefIdentity>();
  private observed = false;

  /**
   * 整体替换为最新 snapshot；其中缺失的 ref 视为已消失，不能沿用旧记录。
   */
  record(refs: Map<string, RefIdentity>): void {
    if (refs.size === 0) return; // 页面不可读时没有新事实，保留上一份可用 witness。
    this.seen = new Map(refs);
    this.observed = true;
  }

  /** 模型最后一次在该 ref 看到的身份。 */
  get(ref: string): RefIdentity | undefined {
    return this.seen.get(ref);
  }

  /** 记录过至少一次 snapshot 后为 true。 */
  get hasObserved(): boolean {
    return this.observed;
  }
}

/**
 * 将写入目标与模型最后观察的身份比较。目标不是 ref、从未观察或当前页面不可读时均视为
 * fresh，因为这些情况都不能证明目标已经移动。
 */
export async function checkRefFreshness(
  command: readonly string[],
  witness: RefWitness,
  perception: Perception,
  signal?: AbortSignal,
): Promise<FreshnessResult> {
  const verb = command[0];
  if (!verb || !VALUE_WRITING_VERBS.has(verb)) return { fresh: true };

  const target = command[1];
  const match = target ? REF_PATTERN.exec(target.trim()) : null;
  if (!match) return { fresh: true };

  const ref = match[1]!;
  const remembered = witness.get(ref);

  // 从未观察时没有 before 可比较，不能虚构身份并拒绝合法的首次写入。
  if (!remembered) return { fresh: true };

  // 仅当历史身份含列时测量当前列；几何读取按元素计费，无历史列也没有比较价值。
  const currentMap = remembered.column !== undefined
    ? await perception.refMapWithColumns(signal)
    : await perception.refMap(signal);
  const current = currentMap.get(ref);

  if (!current) {
    // ref 消失会使命令显式失败并由 judge 判为 location，无需在此重复拒绝。
    return { fresh: true };
  }

  if (sameIdentity(remembered, current)) return { fresh: true };

  // 匿名元素多为布局 wrapper，其身份差异不足以支持拒绝。
  if (!isIdentifiable(remembered) || !isIdentifiable(current)) {
    debugLog(
      `[refFreshness] @${ref} differs but is not identifiable ` +
        `(${describe(remembered)} -> ${describe(current)}); allowed`,
    );
    return { fresh: true };
  }

  debugLog(
    `[refFreshness] @${ref} moved: ${describe(remembered)} -> ${describe(current)}`,
  );

  return {
    fresh: false,
    reason:
      `@${ref} is no longer the element you selected. When you last looked it was ` +
      `${describe(remembered)}; the page has since changed and @${ref} is now ` +
      `${describe(current)}. The page renumbers its references when it adds or removes ` +
      `elements, so a reference taken before a change can point at a different element ` +
      `afterwards — writing to it would silently edit the wrong thing. ` +
      `Take ["snapshot", "-i"] and use the references it returns.`,
  };
}

/**
 * role 与 name 必须同时匹配；值变化不属于身份变化。两侧还必须来自同一种 snapshot，
 * 否则文本与 JSON 对匿名容器的表示差异会使未变化元素也比较不等。
 */
function sameIdentity(a: RefIdentity, b: RefIdentity): boolean {
  if (a.role !== b.role || a.name !== b.name) return false;

  // role/name 在表格中可能重复；两侧都有列时由列决定。任一缺列时仍按 role/name 比较，
  // 因为无法测量不等于目标已移动；credential 会记录实际采用的绑定强度。
  if (a.column !== undefined && b.column !== undefined) {
    return a.column === b.column;
  }
  return true;
}

/** 匿名 generic 多为布局元素，身份差异不足以证明 ref 已移动；只判断可识别目标。 */
function isIdentifiable(id: RefIdentity): boolean {
  if (id.name) return true;
  return id.role !== '' && id.role !== 'generic';
}

/** 将 ref 身份渲染为模型可理解的拒绝说明。 */
function describe(id: RefIdentity): string {
  const base = describeIdentity(id);
  // 表格中 role/name 可能相同，列才是拒绝信息中真正变化的部分。
  return id.column ? `${base} in column "${id.column}"` : base;
}

function describeIdentity(id: RefIdentity): string {
  if (!id.role && !id.name) return 'an element the page did not describe';
  if (!id.name) return `an unnamed ${id.role}`;
  if (!id.role) return `"${id.name}"`;
  return `${id.role} "${id.name}"`;
}
