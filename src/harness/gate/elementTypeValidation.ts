/**
 * Element type validation: refuse a write whose verb does not fit the element.
 *
 * The failure this exists for: the model sends `fill` at a combobox and the text
 * lands nowhere useful, so every later step in the task builds on a field that
 * was never set. On the page that motivated this, the two controls sit in the
 * same row and the dropdown carries no accessible name at all —
 *
 *   - combobox [expanded=false, ref=e5]: 选择主色系
 *   - textbox "自定义名称" [ref=e6]
 *
 * — so the only text distinguishing them is the dropdown's *current value*,
 * which reads exactly like a placeholder. Prose in the prompt did not fix it
 * (measured: no change), because the model is not disobeying an instruction, it
 * is misreading the page.
 *
 * The check runs in the gate, before the card. Three reasons it belongs there:
 * the role can be probed without the model asking, the user is never shown a
 * card they would have to decline, and the refusal text goes back to the model
 * as an observation it can act on.
 *
 * **A refusal must never rest on a failed lookup.** An unreadable role means we
 * do not know, and "we do not know" is not evidence of a mismatch — so it
 * passes. That branch is also how this module failed silently once already:
 * `describe()` returned undefined for every ref, every call took the permissive
 * branch, and nothing appeared in any log. Hence the regression rows in
 * `samples/perception/refResolution.samples.ts`, and hence the debug line below.
 */

import type { Perception } from '../perception/perception.js';
import { debugLog } from '../../runtime/logging/debug.js';

export type ValidationResult =
  | { valid: true }
  | { valid: false; reason: string; suggestions?: string[] };

/** Verbs that type free text into an element. */
const TEXT_ENTRY_VERBS = new Set(['fill', 'type']);

/**
 * Roles that accept typed text.
 *
 * `combobox` is deliberately absent even though some are editable: agent-browser
 * reports the ARIA role, which does not say whether this one has a text input
 * behind it. Refusing an editable combobox costs one retry through `select`;
 * allowing a plain `<select>` costs the whole task.
 */
const TEXT_ENTRY_ROLES = new Set(['textbox', 'searchbox', 'textarea', 'input', 'spinbutton']);

/** Roles that pick from a fixed set. Typing at these is the bug. */
const SELECTION_ROLES = new Set([
  'combobox',
  'select',
  'listbox',
  'option',
  'menu',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'radio',
  'radiogroup',
  'checkbox',
  'switch',
  'slider',
  'tab',
]);

/** A ref as the model writes it: `@e4`, or `e4`. */
const REF_PATTERN = /^@?e\d+$/;

/**
 * Check that a command's verb fits its target element.
 *
 * Only text-entry verbs are checked; everything else passes. Returns valid when
 * the target is not a ref or its role cannot be read — see the note above on why
 * an unknown role must not produce a refusal.
 */
export async function validateElementType(
  command: readonly string[],
  perception: Perception,
  signal?: AbortSignal,
): Promise<ValidationResult> {
  const verb = command[0];
  const target = command[1];

  if (!verb || !TEXT_ENTRY_VERBS.has(verb)) return { valid: true };
  if (!target?.trim() || !REF_PATTERN.test(target.trim())) return { valid: true };

  const description = await perception.describe(target, signal);
  const role = description?.role?.toLowerCase();

  if (!role) {
    // Not a mismatch — a lookup that did not answer. Logged because this exact
    // branch silently swallowed every call once, and a validator that never
    // fires looks identical to one that finds nothing wrong.
    debugLog(`[elementType] role unresolved for ${target}; ${verb} passed unchecked`);
    return { valid: true };
  }

  if (SELECTION_ROLES.has(role)) {
    // The label is often the dropdown's *current value* rather than a name, so
    // it is quoted as "reads" instead of presented as what the element is
    // called. When resolution fell back to the role itself there is no label to
    // report, and repeating the role back ("a combobox (reads \"combobox\")")
    // would be noise in text the model has to act on.
    const label = description?.label;
    const reads = label && label.toLowerCase() !== role ? ` (reads "${label}")` : '';
    return {
      valid: false,
      reason:
        `${target} is ${article(role)} ${role}${reads}, not a text field, so "${verb}" cannot ` +
        `enter text there. ${capitalize(article(role))} ${role} only accepts one of its ` +
        `existing options.`,
      suggestions: [
        `To choose an option: ["select", "${target}", "<option text>"] — or ["click", "${target}"], ` +
          `then snapshot and click the option you want.`,
        `To enter free text: it belongs in a different element. Take ["snapshot", "-i"] and look for ` +
          `a textbox — on a form row these sit side by side, and the text field is usually the ` +
          `one after the dropdown.`,
      ],
    };
  }

  if (!TEXT_ENTRY_ROLES.has(role)) {
    debugLog(`[elementType] ${verb} at unlisted role "${role}" for ${target}; allowed`);
  }

  return { valid: true };
}

/**
 * List the text fields on the page, so a refusal can name the alternatives.
 *
 * Reads `data.refs` from the `--json` envelope — the browser's own role map,
 * rather than a regex over rendered lines. The earlier version of this parsed
 * text that `--json` never produces, so it always returned nothing and the
 * refusal carried no alternatives at all.
 *
 * Best-effort throughout: an empty list still leaves the caller with a refusal
 * that explains itself.
 */
export async function findNearbyTextboxes(
  perception: Perception,
  signal?: AbortSignal,
  limit = 6,
): Promise<string[]> {
  try {
    const observation = await perception.structure(signal);
    const refs = parseRefs(observation.text);

    const found: string[] = [];
    for (const [ref, entry] of refs) {
      const role = entry.role?.toLowerCase();
      if (!role || !TEXT_ENTRY_ROLES.has(role)) continue;
      found.push(entry.name ? `@${ref} — ${role} "${entry.name}"` : `@${ref} — ${role}`);
      if (found.length >= limit) break;
    }
    return found;
  } catch {
    return [];
  }
}

/** "an option", "a combobox". The refusal is prose the model reads. */
function article(word: string): string {
  return /^[aeiou]/i.test(word) ? 'an' : 'a';
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * Pull the ref map out of a snapshot, from either form it arrives in.
 *
 * `structure()` goes through `read` (plain text) while `describe()` goes through
 * `probe` (`--json`). Handling both here means callers do not have to know which
 * one they were handed — the mistake that produced the dead regex.
 */
function parseRefs(
  text: string,
): Map<string, { role?: string; name?: string }> {
  const out = new Map<string, { role?: string; name?: string }>();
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
            ...(typeof entry.role === 'string' ? { role: entry.role } : {}),
            ...(typeof entry.name === 'string' && entry.name.trim()
              ? { name: entry.name.trim() }
              : {}),
          });
        }
        return out;
      }
    } catch {
      // Not an envelope. Fall through to the text form.
    }
  }

  // Plain text. `[ref=eN]` may be preceded by other attributes, and the name may
  // be absent — both observed on the page this module was written for.
  for (const line of text.split('\n')) {
    const match = /^\s*-?\s*([a-zA-Z]+)\s*(?:"((?:[^"\\]|\\.)*)")?[^\[]*\[[^\]]*\bref=(e\d+)\b/.exec(
      line,
    );
    if (!match) continue;
    const [, role, name, ref] = match;
    out.set(ref!, {
      ...(role ? { role } : {}),
      ...(name?.trim() ? { name: name.replace(/\\(.)/g, '$1').trim() } : {}),
    });
  }
  return out;
}
