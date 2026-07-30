/**
 * Element type validation: prevent mismatched operations.
 *
 * The model sometimes chooses the wrong element — filling a combobox when it
 * should fill a textbox, for example. This module catches those mistakes before
 * they reach the browser, providing clear feedback about what went wrong and
 * what alternatives exist.
 *
 * Validation runs in the gate, after the target is resolved but before approval
 * is requested. This is the right place for three reasons:
 *
 * 1. We can probe the element's role without the model having asked for it.
 * 2. We catch the error before showing a card the user would have to decline.
 * 3. The refusal message goes back to the model, which can correct itself.
 */

import type { Perception } from '../perception/perception.js';

/**
 * Validation result: either valid, or invalid with a reason and suggestions.
 */
export type ValidationResult =
  | { valid: true }
  | {
      valid: false;
      reason: string;
      suggestions?: string[];
    };

/**
 * Validate that a command's target element is compatible with the operation.
 *
 * Currently checks:
 * - `fill` and `type` require textbox, textarea, or searchbox (not combobox/select)
 *
 * Returns immediately if the command has no target or the target cannot be probed.
 * This is best-effort validation, not a hard gate: an unverifiable element is not
 * a reason to refuse a write the user might still want.
 */
export async function validateElementType(
  command: readonly string[],
  perception: Perception,
  signal?: AbortSignal,
): Promise<ValidationResult> {
  const verb = command[0];
  const target = command[1];

  // Only validate commands that set text values
  if (verb !== 'fill' && verb !== 'type') {
    return { valid: true };
  }

  // No target, or target doesn't look like a ref — pass through
  if (!target?.trim() || !/^@?e\d+$/.test(target.trim())) {
    return { valid: true };
  }

  // Probe the target's role
  const description = await perception.describe(target, signal);
  if (!description?.role) {
    // Cannot determine role — pass through rather than block
    return { valid: true };
  }

  const role = description.role.toLowerCase();

  // Check: fill/type should target text-entry fields, not selection widgets
  if (verb === 'fill' || verb === 'type') {
    // Valid roles for text entry
    const validTextRoles = new Set([
      'textbox',
      'textarea',
      'searchbox',
      'input', // Generic input, likely text
    ]);

    // Invalid roles (selection widgets)
    const invalidRoles = new Set([
      'combobox',
      'select',
      'listbox',
      'menu',
      'menuitem',
    ]);

    if (invalidRoles.has(role)) {
      const label = description.label || target;
      return {
        valid: false,
        reason:
          `Cannot ${verb} "${label}" (${target}): it is a ${role}, not a text input field. ` +
          `Use "select" or "click" to choose from a ${role}, not "${verb}" to enter free text.`,
        suggestions: [
          `If you need to choose from preset options, use: ["select", "${target}", "option-text"]`,
          `If you need to enter custom text, look for a nearby textbox instead of this ${role}.`,
        ],
      };
    }

    // Also check: some roles are ambiguous or wrong
    if (!validTextRoles.has(role)) {
      // Unknown or unexpected role for text entry — warn but don't block
      // This lets through edge cases while logging suspicious attempts
      console.warn(
        `[validation] ${verb} on unusual role "${role}" for ${target} (${description.label})`,
      );
    }
  }

  return { valid: true };
}

/**
 * Find nearby textbox elements that might be what the model meant.
 *
 * When validation fails, this helps the model find the right target. Looks at
 * the last snapshot for textbox elements near the failed target.
 *
 * Best-effort: if the snapshot is unavailable or contains no textboxes, returns
 * an empty array. The model still gets the refusal message and can take a new
 * snapshot itself.
 */
export async function findNearbyTextboxes(
  perception: Perception,
  signal?: AbortSignal,
): Promise<string[]> {
  try {
    // Get the interactive snapshot
    const snapshot = await perception.structure(signal);
    if (!snapshot.text) return [];

    // Parse for textbox lines
    const lines = snapshot.text.split('\n');
    const textboxRefs: string[] = [];

    for (const line of lines) {
      // Match lines like: - textbox "Custom name" [ref=e6]
      const match = /^\s*-\s*textbox\s+"([^"]*)"\s+\[ref=(@?e\d+)\]/.exec(line);
      if (match) {
        const label = match[1];
        const ref = match[2];
        textboxRefs.push(`${ref} ("${label}")`);
      }
    }

    return textboxRefs.slice(0, 5); // Limit to 5 suggestions
  } catch {
    return [];
  }
}
