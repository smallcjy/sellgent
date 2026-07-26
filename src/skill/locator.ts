/**
 * Element locator strategy (v0.7.0 CP3).
 *
 * Pure function that translates natural-language element descriptions into
 * browser node references. It only selects an action-compatible element when
 * the evidence is unique; uncertainty is returned for the caller to block.
 */

import type { BrowserSnapshot, SnapshotNode } from '../platform/browser.js';
import type { SkillDefinition } from './types.js';

export type LocateAction = 'click' | 'fill';

/** Element location result safe to use for a browser action. */
export interface LocatedElement {
  /** Browser node reference (e.g., "e123"). */
  ref: string;
  /** Element description (for audit). */
  description: string;
  /** ARIA role. */
  role: string;
  /** Node name (accessible name). */
  name?: string;
  /** Deterministic evidence used to select this target. */
  fingerprint: string;
}

export type LocateElementResult =
  | { status: 'found'; element: LocatedElement; strategy: 'hint' | 'semantic' }
  | { status: 'not_found'; reason: 'empty_snapshot' | 'no_action_compatible_candidate' | 'no_semantic_match' }
  | { status: 'ambiguous'; candidates: Array<{ role: string; name?: string }> };

export interface LocateElementOptions {
  action: LocateAction;
  description: string;
  pageHints: SkillDefinition['page_hints'];
  snapshot: BrowserSnapshot;
}

const FILLABLE_ROLES = new Set(['textbox', 'searchbox', 'combobox']);
const CLICKABLE_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'menuitem', 'tab']);
const ROLE_TERMS = ['按钮', 'button', '链接', 'link', '输入框', '文本框', 'input', 'textbox', '搜索框', '搜索栏', '搜索输入框', 'search box', 'search field', 'search input', 'searchbox', 'combobox'];
const GENERIC_TERMS = ['百度首页的', '百度首页', '首页的', '首页', '的', '框', '栏', 'field', 'box'];

/** Locate an action-compatible element using hints first, then semantic matching. */
export async function locateElement(options: LocateElementOptions): Promise<LocateElementResult> {
  const entries = Object.entries(options.snapshot.refs);
  if (entries.length === 0) return { status: 'not_found', reason: 'empty_snapshot' };

  const compatible = entries.filter(([, node]) => isActionCompatible(node, options.action));
  if (compatible.length === 0) return { status: 'not_found', reason: 'no_action_compatible_candidate' };

  const hintResult = findByHint(options, compatible);
  if (hintResult) return hintResult;
  return findBySemantic(options, compatible);
}

function findByHint(
  options: LocateElementOptions,
  candidates: Array<[string, SnapshotNode]>,
): LocateElementResult | undefined {
  const hint = options.pageHints.key_elements?.find((entry) =>
    entry.description.toLowerCase() === options.description.toLowerCase(),
  );
  if (!hint) return undefined;

  const parts = parseHint(hint.hint);
  const matches = candidates.filter(([, node]) =>
    (!parts.role || node.role === parts.role)
    && (!parts.textContains || includesNormalized(node.name, parts.textContains)),
  );
  return decide(options.description, matches, 'hint', false);
}

function findBySemantic(
  options: LocateElementOptions,
  candidates: Array<[string, SnapshotNode]>,
): LocateElementResult {
  const query = parseQuery(options.description, options.action);
  const roleCandidates = query.roles.length === 0
    ? candidates
    : candidates.filter(([, node]) => query.roles.includes(node.role));
  if (roleCandidates.length === 0) return { status: 'not_found', reason: 'no_action_compatible_candidate' };

  const scored = roleCandidates.map(([ref, node]) => ({ ref, node, score: score(node, query) }));
  const strongest = Math.max(...scored.map((candidate) => candidate.score));
  const hasContentEvidence = query.terms.length === 0 || strongest > 20;
  const matches = hasContentEvidence
    ? scored.filter((candidate) => candidate.score === strongest && candidate.score > 0)
      .map(({ ref, node }) => [ref, node] as [string, SnapshotNode])
    : [];

  if (matches.length > 0) return decide(options.description, matches, 'semantic', false);

  // A semantic field intent may safely use a role-only fallback only if there
  // is one action-compatible candidate. Dynamic search suggestions are often
  // exposed as the accessible name instead of a stable "search" label.
  if (query.roles.length > 0 && roleCandidates.length === 1) {
    return decide(options.description, roleCandidates, 'semantic', true);
  }
  return { status: 'not_found', reason: 'no_semantic_match' };
}

function decide(
  description: string,
  candidates: Array<[string, SnapshotNode]>,
  strategy: 'hint' | 'semantic',
  roleOnly: boolean,
): LocateElementResult {
  if (candidates.length === 0) return { status: 'not_found', reason: 'no_semantic_match' };
  if (candidates.length > 1) {
    return {
      status: 'ambiguous',
      candidates: candidates.map(([, node]) => ({ role: node.role, ...(node.name ? { name: node.name } : {}) })),
    };
  }
  const [ref, node] = candidates[0];
  return {
    status: 'found',
    strategy,
    element: {
      ref,
      description,
      role: node.role,
      ...(node.name ? { name: node.name } : {}),
      fingerprint: targetFingerprint(node, roleOnly),
    },
  };
}

function parseQuery(description: string, action: LocateAction): { roles: string[]; terms: string[]; searchIntent: boolean } {
  const normalized = normalize(description);
  const searchIntent = ['搜索框', '搜索栏', '搜索输入框', 'search box', 'search field', 'search input', 'searchbox'].some((term) => normalized.includes(normalize(term)));
  const roles = searchIntent
    ? ['searchbox', 'textbox', 'combobox']
    : normalized.includes('按钮') || normalized.includes('button')
      ? ['button']
      : normalized.includes('链接') || normalized.includes('link')
        ? ['link']
        : normalized.includes('输入框') || normalized.includes('文本框') || normalized.includes('input') || normalized.includes('textbox') || normalized.includes('combobox')
          ? [...FILLABLE_ROLES]
          : [];
  let remaining = normalized;
  for (const term of [...ROLE_TERMS, ...GENERIC_TERMS]) remaining = remaining.replaceAll(normalize(term), ' ');
  const terms = remaining.split(/\s+/).filter((term) => term.length > 1);
  return { roles: roles.filter((role) => isRoleCompatible(role, action)), terms, searchIntent };
}

function score(node: SnapshotNode, query: { roles: string[]; terms: string[]; searchIntent: boolean }): number {
  const name = normalize(node.name ?? '');
  let value = query.roles.includes(node.role) ? 20 : 0;
  if (query.searchIntent && node.role === 'searchbox') value += 20;
  for (const term of query.terms) if (name.includes(term)) value += 30;
  return value;
}

function isActionCompatible(node: SnapshotNode, action: LocateAction): boolean {
  return isRoleCompatible(node.role, action);
}

function isRoleCompatible(role: string, action: LocateAction): boolean {
  return action === 'fill' ? FILLABLE_ROLES.has(role) : CLICKABLE_ROLES.has(role);
}

function parseHint(hint: string): { role?: string; textContains?: string } {
  const result: { role?: string; textContains?: string } = {};
  for (const part of hint.split(',').map((value) => value.trim())) {
    if (part.startsWith('role=')) result.role = part.substring(5);
    else if (part.includes('text contains')) {
      const match = part.match(/text contains ['"](.+)['"]/);
      if (match) result.textContains = match[1];
    }
  }
  return result;
}

function targetFingerprint(node: SnapshotNode, roleOnly: boolean): string {
  return `${node.role}:${roleOnly ? '' : normalize(node.name ?? '')}`;
}

function includesNormalized(value: string | undefined, target: string): boolean {
  return normalize(value ?? '').includes(normalize(target));
}

function normalize(value: string): string {
  return value.toLowerCase().trim().replace(/\s+/g, ' ');
}
