import type { Perception } from './perception.js';

/**
 * Did a scroll actually move anything?
 *
 * `scroll` is a read verb, so it never passes the judge, and the browser prints
 * `✓ Done` the moment it dispatches the command — whether or not the page moved.
 * On a page whose scrolling is done by a component rather than by a native
 * overflow container, that is a lie, and it is the expensive kind: the model
 * asks for a scroll, is told it worked, takes a snapshot, sees byte-identical
 * output, and has no account of what went wrong other than "try again".
 *
 * Measured on the AliExpress product-publish page (agent-browser 0.31.1):
 *
 *     scroll right 600 -s .ait-table-tbody-virtual-holder-inner  → ✓ Done, moved 0px
 *     scroll down 300                                            → ✓ Done, moved 0px
 *     scroll up 300                                              → ✓ Done, moved 0px
 *
 * Two separate reasons on that one page. The SKU table is an rc-virtual-list:
 * `overflow-x: visible` with a hand-drawn scrollbar thumb, so there is no native
 * scroll position to set — even assigning `scrollLeft` directly is discarded.
 * The page body does not scroll either; a `.layout-region` div does, and a
 * window-level scroll command never reaches it.
 *
 * A model given six identical snapshots retries six times. A model told the
 * container did not move stops asking for scrolls and reaches for
 * `scrollintoview`, which does work on that same table. That is the whole gain
 * here: not making scrolling work everywhere, but never claiming it worked.
 *
 * The probe is a bounding box. `get box` reports viewport-relative coordinates,
 * so anything that scrolls changes them, and it costs one command against one
 * element rather than a full snapshot diff. What it cannot see, it says nothing
 * about: no anchor, no verdict.
 */

/** Viewport-relative position of the element used to detect movement. */
interface Point {
  x: number;
  y: number;
}

/** The outcome of watching one scroll command. */
export type ScrollEffect =
  | { kind: 'moved'; dx: number; dy: number }
  | { kind: 'still'; anchor: string }
  | { kind: 'unknown' };

/** Sub-pixel jitter is not movement; a real scroll moves whole pixels. */
const MOVED_THRESHOLD = 1;

/** Is this command a scroll whose effect is worth checking? */
export function isScroll(command: readonly string[]): boolean {
  return command[0] === 'scroll';
}

/**
 * Pick the element whose position tells us whether the scroll landed.
 *
 * A scroll aimed at a container is checked against that container's own
 * contents — `--selector X` means "scroll X", so the thing that should move is
 * inside X. Without a selector the scroll is page-level and any element with a
 * stable position will do; `body` is not usable for this (its box does not
 * track a scrolling inner container), so the caller supplies a ref the model
 * has been working with.
 */
export function scrollAnchor(
  command: readonly string[],
  fallbackRef?: string,
): string | undefined {
  const selector = selectorOf(command);
  if (selector) return `${selector} > *`;
  return fallbackRef;
}

/** The `--selector` / `-s` value of a scroll command, if it carries one. */
function selectorOf(command: readonly string[]): string | undefined {
  for (let i = 1; i < command.length; i++) {
    const arg = command[i];
    if (arg === '--selector' || arg === '-s') return command[i + 1]?.trim() || undefined;
    if (arg?.startsWith('--selector=')) return arg.slice('--selector='.length).trim() || undefined;
  }
  return undefined;
}

/**
 * Read the anchor's position, or nothing.
 *
 * Returns undefined when the element cannot be measured. That is the honest
 * answer, and it is why `unknown` exists as an outcome: a probe that failed is
 * not evidence the page stood still, and reporting it as such would accuse a
 * working scroll of doing nothing.
 */
export async function readAnchor(
  perception: Perception,
  anchor: string,
  signal?: AbortSignal,
): Promise<Point | undefined> {
  const observation = await perception.box(anchor, signal);
  return observation;
}

/** Compare two readings. Either side missing means we cannot say. */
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
  return { kind: 'moved', dx, dy };
}

/**
 * What the model reads after a scroll that did not move anything.
 *
 * Names the alternative rather than only the problem. `scrollintoview` is what
 * works on the component-scrolled tables this was written for, and a model told
 * "it did not move" without being told what does move it will simply rephrase
 * the same scroll.
 */
export function renderScrollEffect(effect: ScrollEffect): string {
  if (effect.kind !== 'still') return '';

  return (
    'The scroll command was accepted, but nothing moved: the page is in the same ' +
    'position as before. Scrolling here is handled by the page\'s own code rather ' +
    'than by the browser, so scroll commands are discarded silently. ' +
    'Use ["scrollintoview","@eN"] on the element you are trying to reach — that ' +
    'goes through the page and does move these containers. ' +
    'Do not resend the scroll; it will report success and do nothing again.'
  );
}
