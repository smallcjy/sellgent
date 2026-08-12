import type { Channel, ChannelResult } from '../channel/channel.js';
import { resolveColumns } from './columnLabels.js';

/**
 * Perception: what the page actually says, in two layers.
 *
 * The old kernel handed the model `executed / blocked / unknown` and nothing
 * else. A model that cannot see the field it just typed into has to retry
 * blind, and blind retries do not converge — they accumulate. That is the root
 * of the error rate, not a shortage of tool definitions.
 *
 * So the rule here is: return what the browser said, unedited. No status codes,
 * no summarising, no re-wording. If a save button now reads "Saved", the model
 * should see the word "Saved".
 *
 * Progressive disclosure keeps that affordable:
 *   Layer 1 — structure: what regions and interactive elements exist.
 *   Layer 2 — on demand: the text of one region, one value, one condition.
 *
 * Never a full-page dump every round. A page's structure is small and stable;
 * its content is large and mostly irrelevant to the current decision.
 */

/** What one ref resolved to: the browser's own answer, not our reading of it. */
export interface RefIdentity {
  role: string;
  /** Accessible name. Empty for elements that have none — an unnamed `<select>`. */
  name: string;
  /**
   * The table column this element sits in, when the page has one to give.
   *
   * Role and name are not enough to tell one table cell from another: a price
   * grid renders twenty-one cells that all answer `textbox "请输入"`, so any
   * check comparing identity passes between any two of them. The column is the
   * part that differs, and without it "this credential is bound to its target"
   * is a promise about a string that every cell shares.
   *
   * Absent on pages with no column headers, and absent when geometry could not
   * be read. Both mean "we cannot say", which callers must treat differently
   * from "these are in different columns".
   */
  column?: string;
}

/**
 * What one element's state reads right now — the checkable part of a click.
 *
 * Exactly one field is populated, decided by role. Both are optional because
 * "we could not read it" has to be distinguishable from a value: `checked:
 * false` and "this element has no checked state" are different observations,
 * and merging them would let the judge report a failure it did not see.
 */
export interface ElementState {
  /** For checkbox, radio, switch. */
  checked?: boolean;
  /**
   * `aria-expanded` on a dropdown trigger, parsed.
   *
   * Absent — rather than `false` — when the attribute is missing, which is the
   * case on every plain button. "This element has no expanded state" and "it is
   * collapsed" are different observations, and collapsing them would report an
   * unchanged button as a failed click.
   */
  expanded?: boolean;
}

/** Roles whose state lives in `checked` rather than in `aria-expanded`. */
const CHECKED_ROLES = new Set([
  'checkbox',
  'radio',
  'switch',
  'menuitemcheckbox',
  'menuitemradio',
]);

/** One observation. `text` is verbatim browser output. */
export interface Observation {
  /** The command that produced this, for the audit trail. */
  command: readonly string[];
  /** Verbatim stdout. This is what the model reads. */
  text: string;
  /** Verbatim stderr, when the browser wrote any. */
  errorText?: string;
  /** Process exit code; non-zero is a fact to reason about, not an exception. */
  exitCode: number | null;
}

export class Perception {
  constructor(private readonly channel: Channel) {}

  /**
   * Layer 1 — page structure.
   *
   * The interactive-only accessibility snapshot: roles, names, and the `@eN`
   * refs the model needs to act. Compact enough to send every round, and it
   * carries the refs, which is why it comes first rather than a text dump.
   */
  async structure(signal?: AbortSignal): Promise<Observation> {
    return this.observe(['snapshot', '-i'], signal);
  }

  /**
   * Layer 2 — read content.
   *
   * `target` narrows to one element or region when given; without it this is
   * the full accessibility tree, which is the expensive form and should be
   * asked for deliberately.
   */
  async content(target?: string, signal?: AbortSignal): Promise<Observation> {
    const argv = target ? ['get', 'text', target] : ['snapshot'];
    return this.observe(argv, signal);
  }

  /**
   * Read one field's current value — what the gate binds a credential to, and
   * what a write is judged against afterward.
   *
   * This one goes through `probe` rather than `read`, unlike everything else
   * here: the model did not ask for this look, the gate took it. That is the
   * distinction `probe` exists for, and it is what lets the audit trail tell
   * "the model observed" from "we verified".
   *
   * `text` carries the value itself, not the JSON envelope it arrived in.
   * Callers compare values; making each one unwrap the transport would put the
   * same parsing in two places, and two copies drift.
   */
  async value(target: string, signal?: AbortSignal): Promise<Observation> {
    const command = ['get', 'value', target];
    const outcome = await this.channel.probe(command, signal);

    if (outcome.kind === 'refused') {
      return { command, text: outcome.message, exitCode: null };
    }

    const { result } = outcome;
    return {
      command,
      text: extractValue(result.stdout),
      ...(result.stderr ? { errorText: result.stderr } : {}),
      exitCode: result.exitCode,
    };
  }

  /**
   * Where an element sits in the viewport right now.
   *
   * A probe: taken to check whether a scroll landed, never because the model
   * asked. Viewport-relative, which is the whole reason it can answer that —
   * anything that scrolls changes these numbers, and reading one element costs
   * a single command rather than a snapshot diff.
   *
   * Returns undefined when the element cannot be measured. "We could not look"
   * is not "it did not move", and the caller has to be able to tell them apart.
   */
  async box(
    target: string,
    signal?: AbortSignal,
  ): Promise<{ x: number; y: number; width?: number } | undefined> {
    try {
      const outcome = await this.channel.probe(['get', 'box', target], signal);
      if (outcome.kind === 'refused') return undefined;
      return parseBox(outcome.result.stdout);
    } catch {
      return undefined;
    }
  }

  /**
   * One element's observable state, read without taking a snapshot.
   *
   * This is what makes a click checkable. `value` answers for the verbs that
   * set a value; nothing answered for `click`, `check`, and `uncheck`, so the
   * judge saw `attempted: false` and passed every one of them. Measured on one
   * real run: 96 clicks, 0 verified — and upstream returns
   * `{"success":true,"error":null}` for a click that landed on nothing, so
   * "it exited 0" was the only evidence there was. That is INVARIANTS #9.
   *
   * **A snapshot is deliberately not used here.** Taking one rebinds every
   * `@eN` to document order (measured: after `snapshot`, a held `@e5` addressed
   * a newly-prepended row rather than the element it was chosen for). A check
   * that invalidated the refs around it would break the batch it is meant to
   * protect. Per-element reads leave numbering alone.
   *
   * One probe per call, picked by role:
   *   checkbox / radio / switch  → `is checked`      → `checked`
   *   everything else            → `get attr aria-expanded` → `expanded`
   *
   * Returns undefined when nothing could be read — a plain button carries no
   * state, and a click that navigated away leaves nothing to read at all. Both
   * are "we could not look", which the judge must treat as unverified rather
   * than as failure. Same rule as `value` and `box`.
   */
  async state(
    target: string,
    role: string | undefined,
    signal?: AbortSignal,
  ): Promise<ElementState | undefined> {
    if (!/^@?e\d+$/.test(target.trim())) return undefined;

    const checkedRole = CHECKED_ROLES.has((role ?? '').toLowerCase());
    const command = checkedRole
      ? ['is', 'checked', target]
      : ['get', 'attr', target, 'aria-expanded'];

    try {
      const outcome = await this.channel.probe(command, signal);
      if (outcome.kind === 'refused') return undefined;
      if (outcome.result.exitCode !== 0 && outcome.result.exitCode !== null) {
        return undefined;
      }

      if (checkedRole) {
        const checked = parseChecked(outcome.result.stdout);
        return checked === undefined ? undefined : { checked };
      }

      // `aria-expanded` is absent on plain buttons, and absent has to read as
      // "nothing to judge" rather than as `false` — otherwise every button on
      // the page reports an unchanged state and gets called a failure.
      const expanded = extractValue(outcome.result.stdout);
      if (expanded !== 'true' && expanded !== 'false') return undefined;
      return { expanded: expanded === 'true' };
    } catch {
      return undefined;
    }
  }

  /**
   * Layer 2 — wait for a condition.
   *
   * Waiting on an observable condition instead of a fixed delay is the
   * difference between "the page settled" and "some milliseconds passed".
   * A timeout is a legitimate answer here: it tells the model the condition
   * never became true, which is a different failure than never having looked.
   */
  async waitFor(
    condition: { kind: 'text' | 'selector'; value: string },
    signal?: AbortSignal,
  ): Promise<Observation> {
    return this.observe(['wait', condition.kind, condition.value], signal);
  }

  /**
   * What changed since the last snapshot in this session.
   *
   * Serves two callers: the loop, deciding whether an action landed, and the
   * gate, deciding whether the page moved between approval and execution.
   */
  async changes(signal?: AbortSignal): Promise<Observation> {
    return this.observe(['diff', 'snapshot'], signal);
  }

  /**
   * What one element *is*, in the words the page uses for it.
   *
   * A probe, and the gate's reason for wanting it is the confirmation card: the
   * only thing argv carries for a click is `@e7`, and a card that asks someone to
   * approve `click @e7` is asking them to judge something they were never shown.
   * The snapshot already holds the accessible name the page gives that element —
   * "Price", "Delete product", "Pay now" — so the card shows that instead.
   *
   * The same string decides how hard the write is asked about: "Pay now" is the
   * only evidence available that a click moves money.
   *
   * Returns undefined when the ref cannot be resolved. That is not a failure —
   * the card falls back to the raw ref, which is worse to read but still true.
   */
  async describe(
    target: string,
    signal?: AbortSignal,
  ): Promise<{ label: string; role?: string } | undefined> {
    const ref = /^@?(e\d+)$/.exec(target.trim());
    if (!ref) return undefined;

    try {
      const outcome = await this.channel.probe(['snapshot', '-i'], signal);
      if (outcome.kind === 'refused') return undefined;
      return describeRef(outcome.result.stdout, ref[1]!);
    } catch {
      return undefined;
    }
  }

  /**
   * The whole ref → identity map, as the browser reports it right now.
   *
   * A probe: taken to check something, never because the model asked. `describe`
   * answers "what is this one ref"; this answers "what does the page say about
   * all of them", which is what a freshness check needs — the interesting case
   * is a ref that still resolves but resolves to something *else*.
   *
   * Empty map when the page cannot be read. Callers must treat that as "we do
   * not know" rather than "nothing is there".
   */
  async refMap(signal?: AbortSignal): Promise<Map<string, RefIdentity>> {
    try {
      const outcome = await this.channel.probe(['snapshot', '-i'], signal);
      if (outcome.kind === 'refused') return new Map();
      return parseRefMap(outcome.result.stdout);
    } catch {
      return new Map();
    }
  }

  /**
   * The ref → identity map, with each table cell's column filled in.
   *
   * Split from `refMap` rather than folded into it because the column costs
   * geometry — one command per header and per cell — and only a page with
   * column headers can produce one. Callers that do not need to tell two cells
   * of the same table apart should keep using `refMap` and pay nothing.
   *
   * The identities still come from the JSON form, so both sides of any later
   * comparison agree about unnamed containers (see the note in `parseRefMap`).
   * Only the column is added, and only where geometry could answer.
   */
  async refMapWithColumns(signal?: AbortSignal): Promise<Map<string, RefIdentity>> {
    const identities = await this.refMap(signal);
    if (identities.size === 0) return identities;

    try {
      // The rendered form is what carries `columnheader` lines; the JSON form
      // reports the role but not the layout this needs to read.
      const outcome = await this.channel.read(['snapshot', '-i'], signal);
      if (outcome.kind === 'refused') return identities;

      const columns = await resolveColumns(outcome.result.stdout, this, signal);
      for (const { ref, column } of columns) {
        const identity = identities.get(ref);
        if (identity) identities.set(ref, { ...identity, column });
      }
    } catch {
      // No columns is the same answer as a page without a table: say nothing
      // rather than guess. The role+name identity is still valid on its own.
    }
    return identities;
  }

  /**
   * Where the browser currently is.
   *
   * A probe, like `value` — the gate takes this look to stamp a credential, and
   * the model never asked for it. Returns the URL, or an empty string when it
   * cannot be read: the digest is audit metadata, and a page whose address we
   * failed to read is not a reason to refuse a write the user approved.
   */
  async currentUrl(signal?: AbortSignal): Promise<string> {
    try {
      const outcome = await this.channel.probe(['get', 'url'], signal);
      if (outcome.kind === 'refused') return '';
      const text = outcome.result.stdout.trim();
      if (!text) return '';
      try {
        const parsed = JSON.parse(text) as { data?: { url?: unknown } };
        if (parsed?.data?.url) return String(parsed.data.url);
      } catch {
        /* fall through */
      }
      return text;
    } catch {
      return '';
    }
  }

  private async observe(
    argv: readonly string[],
    signal?: AbortSignal,
  ): Promise<Observation> {
    const outcome = await this.channel.read(argv, signal);

    // A refusal is itself an observation. Handing it back in the same shape
    // means the model reads why it was refused and can pick another route,
    // rather than seeing an exception and retrying the same command.
    if (outcome.kind === 'refused') {
      return { command: argv, text: outcome.message, exitCode: null };
    }
    return toObservation(argv, outcome.result);
  }
}

/**
 * Pull the value out of a probe's JSON envelope.
 *
 * Probes ask for `--json`, so the value arrives at `data.value`. The raw-text
 * fallback matters: a probe is verification, and verification that broke on an
 * envelope change would report every write as unverified rather than as failed.
 *
 * An absent or null value becomes `''`, because that is what the page is
 * saying — the field is empty. Returning "unknown" instead would turn an
 * observation into a non-observation.
 */
function extractValue(stdout: string): string {
  const text = stdout.trim();
  if (!text) return '';

  try {
    const parsed = JSON.parse(text) as { data?: { value?: unknown } };
    if (parsed && typeof parsed === 'object' && parsed.data !== undefined) {
      const value = parsed.data.value;
      return value === null || value === undefined ? '' : String(value).trim();
    }
  } catch {
    // Not the envelope. Fall through to the text as it came.
  }

  return text;
}

/**
 * Pull the boolean out of an `is checked` envelope.
 *
 * Undefined for anything that is not a boolean, including a missing key. The
 * caller treats that as "we could not look", which is not the same observation
 * as `false` — a checkbox that reads false did answer, and one whose state
 * could not be read did not. Merging them would let an unreadable probe report
 * a click as having failed to toggle anything.
 */
function parseChecked(stdout: string): boolean | undefined {
  const text = stdout.trim();
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as { data?: { checked?: unknown } };
    const checked = parsed?.data?.checked;
    return typeof checked === 'boolean' ? checked : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pull `{x, y}` out of a `get box` envelope.
 *
 * The payload carries the box alongside launch bookkeeping, so the two
 * coordinates are read by name rather than by position. Anything missing or
 * non-numeric returns undefined: a partial box would compare unequal to itself
 * and report a still page as having moved.
 */
function parseBox(
  stdout: string,
): { x: number; y: number; width?: number } | undefined {
  const text = stdout.trim();
  if (!text) return undefined;

  try {
    const parsed = JSON.parse(text) as {
      data?: { x?: unknown; y?: unknown; width?: unknown };
    };
    const { x, y, width } = parsed?.data ?? {};
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
      // Width rides along for callers that need the horizontal span; a box
      // without one is still a position, so it is optional rather than fatal.
      return typeof width === 'number' && Number.isFinite(width)
        ? { x, y, width }
        : { x, y };
    }
  } catch {
    // Not the envelope. No box, no answer.
  }
  return undefined;
}

/**
 * Find one ref's role and label.
 *
 * `describe` asks through `probe`, which requests `--json`, so what arrives is
 * an envelope carrying an authoritative `data.refs` map:
 *
 *   {"data":{"refs":{"e5":{"name":"","role":"combobox"},
 *                    "e6":{"name":"自定义名称","role":"textbox"}}, ...}}
 *
 * That map is read first, because it is the browser's own answer rather than
 * our reading of a rendered line. This function used to parse only plain text
 * and so returned `undefined` for every ref under `--json` — silently, which
 * made every caller that guards on the role fall through to its permissive
 * branch. Samples for both forms live in
 * `samples/perception/refResolution.samples.ts`.
 *
 * The text fallback stays for the non-JSON form. Two shapes it has to survive:
 *
 *   - textbox "Price" [ref=e2]: 5999
 *   - heading "Element types" [level=1, ref=e1]      ← attributes before the ref
 *   - combobox [expanded=false, ref=e5]: 选择主色系   ← no accessible name at all
 *
 * The last one is why `label` and `role` are returned separately. An unnamed
 * combobox whose only human-readable text is its current value would otherwise
 * be indistinguishable from a text field — for a card, and for anything else
 * asking what this element is.
 */
export function describeRef(
  snapshot: string,
  ref: string,
): { label: string; role?: string } | undefined {
  const entry = parseRefMap(snapshot).get(ref);
  if (!entry) return undefined;
  const { role, name } = entry;
  if (!role && !name) return undefined;

  // A label is for a human reading a card, so an unnamed element falls back to
  // whatever text it does show — its current value in the text form, else its
  // role. Identity does not: see the note in `parseRefMap` on why the value is
  // kept out of `name`.
  const label = name || valueOf(snapshot, ref) || role;
  return { label, ...(role ? { role } : {}) };
}

/** The text after `]:` on a ref's line — an element's rendered value, if any. */
function valueOf(snapshot: string, ref: string): string {
  if (snapshot.trimStart().startsWith('{')) return '';
  const marker = new RegExp(`\\bref=${ref}\\b`);
  const line = snapshot.split('\n').find((l) => marker.test(l));
  return line ? (/\]\s*:\s*(.+)$/.exec(line)?.[1]?.trim() ?? '') : '';
}

/**
 * Parse a snapshot into ref → identity, from either form it arrives in.
 *
 * `structure()` goes through `read` (plain text); `describe()` and `refMap()`
 * go through `probe` (`--json`). One parser handles both so callers never have
 * to know which they were handed — that mistake is exactly what produced the
 * dead code path this replaced, twice, in two different files.
 *
 * JSON first, because `data.refs` is the browser's own role map rather than our
 * reading of a rendered line:
 *
 *   {"data":{"refs":{"e5":{"name":"","role":"combobox"},
 *                    "e6":{"name":"自定义名称","role":"textbox"}}, ...}}
 *
 * Text fallback has to survive three observed shapes:
 *
 *   - textbox "Price" [ref=e2]: 5999
 *   - heading "Element types" [level=1, ref=e1]      ← attributes before the ref
 *   - combobox [expanded=false, ref=e5]: 选择主色系   ← no accessible name at all
 *
 * The last is why `name` may be empty: an unnamed `<select>` whose only readable
 * text is its current value. Reporting that value as if it were a name is how a
 * dropdown comes to look like a text field.
 */
export function parseRefMap(text: string): Map<string, RefIdentity> {
  const out = new Map<string, RefIdentity>();
  if (!text) return out;

  const start = text.indexOf('{');
  if (start !== -1) {
    try {
      const parsed = JSON.parse(text.slice(start)) as {
        data?: { refs?: Record<string, { name?: unknown; role?: unknown }> };
      };
      const refs = parsed?.data?.refs;
      if (refs) {
        for (const [ref, entry] of Object.entries(refs)) {
          out.set(ref, {
            role: typeof entry.role === 'string' ? entry.role.trim() : '',
            name: typeof entry.name === 'string' ? entry.name.trim() : '',
          });
        }
        return out;
      }
    } catch {
      // Not an envelope. Fall through to the text form.
    }
  }

  for (const line of text.split('\n')) {
    // `\b` keeps `ref=e1` from matching `ref=e10`; `[^\[]*` lets other
    // attributes sit between the name and the bracket holding the ref.
    const m = /^\s*-?\s*([a-zA-Z]+)\s*(?:"((?:[^"\\]|\\.)*)")?[^[]*\[[^\]]*\bref=(e\d+)\b/.exec(
      line,
    );
    if (!m) continue;
    const [, role, quoted, ref] = m;

    // Only a quoted accessible name becomes `name`. The text after `]:` is the
    // element's *current value*, and the JSON form reports `name: ""` for the
    // same element — promoting the value here would make the two forms disagree
    // about an element that never changed, which reads as an identity change to
    // anything comparing them. It is also how a valueless dropdown comes to look
    // like a labelled text field.
    out.set(ref!, {
      role: role ?? '',
      name: quoted?.replace(/\\(.)/g, '$1').trim() ?? '',
    });
  }
  return out;
}

function toObservation(
  command: readonly string[],
  result: ChannelResult,
): Observation {
  return {
    command,
    text: result.stdout,
    ...(result.stderr ? { errorText: result.stderr } : {}),
    exitCode: result.exitCode,
  };
}
