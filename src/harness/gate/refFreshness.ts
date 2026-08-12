/**
 * Ref freshness: refuse a write whose target has changed identity since the
 * model last looked.
 *
 * **The invariant, in one line:** a write executes only if its target still is
 * what the model saw when it chose it.
 *
 * The failure this exists for is not a stale ref that fails to resolve — that
 * one is loud and already classified as `location`. It is a stale ref that
 * resolves *to something else*. Measured on `fixtures/pages/stale-refs.html`
 * with agent-browser 0.33.0, selecting a colour inserts controls and the page
 * renumbers underneath:
 *
 *     ref    the model saw          what it became
 *     @e4    option "选择主色系"     button "图片上传"
 *     @e5    option "黄蓝"           combobox      ← row 2's colour dropdown
 *     @e6    option "白色"           textbox       ← row 2's name field
 *
 * So a model that snapshots once, selects a colour, then fills "the next field"
 * writes into row 2's dropdown. Every downstream step then builds on a field
 * that was never set. `fill` returns exit 0, `get value` reads back the text it
 * just wrote, and the judge sees a write that landed — because it *did* land,
 * on the wrong element. Nothing in the four failure classes catches it, which
 * is why this cannot be left to the loop to notice.
 *
 * Why identity and not a page hash: page-level digests fire on every keystroke
 * and every async re-render, so a check built on them refuses constantly and
 * gets switched off. What matters is narrower — did *this* ref change what it
 * points at. Two writes into two untouched fields on a page that mutated
 * elsewhere are both fine, and this lets them through.
 *
 * Fail-open on an unreadable page, deliberately: "we could not look" is not
 * evidence that the target moved, and refusing on it would block writes
 * whenever a probe hiccups. Fail-closed applies to what we *saw*, not to what
 * we failed to see. See `samples/gate/refFreshness.samples.ts` for the rows
 * that pin this.
 */

import type { Perception, RefIdentity } from '../perception/perception.js';
import { debugLog } from '../../runtime/logging/debug.js';

export type FreshnessResult =
  | { fresh: true }
  | { fresh: false; reason: string };

/** A ref as the model writes it: `@e4`, or `e4`. */
const REF_PATTERN = /^@?(e\d+)$/;

/**
 * Verbs this check applies to: the ones that write a value at a target.
 *
 * `click` is deliberately excluded, and that exclusion is the difference
 * between a check that helps and one that gets switched off.
 *
 * The failure being prevented is a *silent* one — a value written into the
 * wrong field, where the command exits 0 and reading it back returns the value
 * just written, so nothing downstream can tell. A misdirected click is not
 * that: the page either visibly does the wrong thing or nothing at all, the
 * model sees it in the next snapshot, and the loop recovers.
 *
 * Against that small gain, clicking is how a page is *explored* — opening a
 * dropdown, revealing a menu, expanding a row — and exploration is exactly when
 * refs churn most. Gating clicks on freshness therefore refuses hardest during
 * the normal operation of a page, which is what happened on the first version
 * of this: opening a colour dropdown became unreachable.
 *
 * Exported: it also bounds what a write batch (`Gate.requestBatchWrite`) may
 * contain. A batch runs its items with no snapshot in between, which only
 * holds because none of these verbs restructure the DOM — measured directly:
 * 8 sequential `fill`s with no intermediate snapshot landed 8/8, and a sibling
 * row prepended mid-batch left an already-held ref pointing at its original
 * element. `click` stays out of both lists for the same reason it is excluded
 * above: it is how a page is explored, and exploration is exactly what
 * reshuffles refs underneath a batch that assumes they hold still.
 */
export const VALUE_WRITING_VERBS = new Set(['fill', 'type', 'select', 'clear', 'upload']);

/**
 * What the model was looking at when it chose a target.
 *
 * Recorded per snapshot the model reads, and consulted when it writes. The
 * store is the loop's, not the gate's: the gate judges one write, and it cannot
 * know what the model saw three rounds ago.
 */
export class RefWitness {
  private seen = new Map<string, RefIdentity>();
  private observed = false;

  /**
   * Record what a snapshot said. Replaces the previous record wholesale —
   * a ref absent from the new snapshot is gone, not remembered from before.
   */
  record(refs: Map<string, RefIdentity>): void {
    if (refs.size === 0) return; // An unreadable page tells us nothing.
    this.seen = new Map(refs);
    this.observed = true;
  }

  /** What the model last saw at this ref, if it ever saw it. */
  get(ref: string): RefIdentity | undefined {
    return this.seen.get(ref);
  }

  /** False until a snapshot has been recorded. */
  get hasObserved(): boolean {
    return this.observed;
  }
}

/**
 * Check one write's target against what the model last saw there.
 *
 * Returns fresh when the ref is not a ref, was never observed, or the page
 * cannot be read — none of those are evidence the target moved.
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

  // Never observed: the model is acting on a ref it did not read from a
  // snapshot in this session. Not this check's business — it has no "before"
  // to compare against, and inventing one would refuse legitimate first writes.
  if (!remembered) return { fresh: true };

  // Columns only, and only when the remembered side has one: measuring geometry
  // costs a command per element, and a page whose witness carries no column has
  // nothing to compare one against.
  const currentMap = remembered.column !== undefined
    ? await perception.refMapWithColumns(signal)
    : await perception.refMap(signal);
  const current = currentMap.get(ref);

  if (!current) {
    // The ref is gone. This is the loud case and it needs no help from us: the
    // command will fail and the judge classifies it `location`.
    return { fresh: true };
  }

  if (sameIdentity(remembered, current)) return { fresh: true };

  // A mismatch between two anonymous elements is not evidence worth refusing
  // on — most of a real page's refs are unnamed layout wrappers.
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
 * Do these describe the same element?
 *
 * Role and name together. Name alone is too weak — a form row repeats
 * `自定义名称` on every row, so matching on it would call row 2's field the
 * same element as row 1's. Role alone is weaker still.
 *
 * A value change is not an identity change: filling a field updates the text
 * after `]:` in the text form, and refusing on that would refuse every second
 * write to the same input.
 *
 * Both sides must come from the same snapshot form. The two forms disagree
 * about unnamed containers — text renders their inner content where JSON
 * reports an empty accessible name — so mixing them makes an untouched element
 * compare unequal to itself. `Gate.witnessPage` is what guarantees this.
 */
function sameIdentity(a: RefIdentity, b: RefIdentity): boolean {
  if (a.role !== b.role || a.name !== b.name) return false;

  // Same role, same name — which on a price grid describes twenty-one different
  // cells. The column is the only thing that separates them, so when both sides
  // have one it decides.
  //
  // Fail-open when either side is missing it, matching the rest of this file:
  // a page without column headers, or geometry that could not be read, is not
  // evidence the target moved. That makes the column guarantee conditional —
  // it holds on pages where columns are measurable, and elsewhere this is the
  // role+name check it always was. `columnVerified` on the credential records
  // which of the two applied, so the audit trail does not have to guess.
  if (a.column !== undefined && b.column !== undefined) {
    return a.column === b.column;
  }
  return true;
}

/**
 * Is this identity specific enough to accuse a ref of having moved?
 *
 * On the real page 6 of 15 refs were `generic ""` — no role distinction worth
 * anything and no name at all. A mismatch involving one of those says almost
 * nothing about whether the element moved, and acting on it costs the model a
 * refusal it cannot act on either.
 *
 * So an anonymous target is not judged. This narrows the check to exactly the
 * elements a value gets written into — those have a role that means something
 * (`textbox`, `combobox`) — and keeps it away from the layout wrappers that
 * make up most of a real page's snapshot.
 */
function isIdentifiable(id: RefIdentity): boolean {
  if (id.name) return true;
  return id.role !== '' && id.role !== 'generic';
}

/** How a ref is named in the refusal the model reads. */
function describe(id: RefIdentity): string {
  const base = describeIdentity(id);
  // Without the column, a refusal on a price grid reads "textbox 请输入 is now
  // textbox 请输入" — true, and useless. The column is the part that moved.
  return id.column ? `${base} in column "${id.column}"` : base;
}

function describeIdentity(id: RefIdentity): string {
  if (!id.role && !id.name) return 'an element the page did not describe';
  if (!id.name) return `an unnamed ${id.role}`;
  if (!id.role) return `"${id.name}"`;
  return `${id.role} "${id.name}"`;
}
