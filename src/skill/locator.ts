/**
 * Element locator strategy (v0.7.0 CP3).
 *
 * Pure function that translates natural language element descriptions
 * into browser node references using a two-tier strategy:
 * 1. Hint matching (if skill defines key_elements)
 * 2. Semantic search fallback (text/role inference)
 */

import type { BrowserSnapshot, SnapshotNode } from '../platform/browser.js';
import type { SkillDefinition } from './types.js';

/** Element location result. */
export interface LocatedElement {
  /** Browser node reference (e.g., "e123"). */
  ref: string;
  /** Element description (for audit). */
  description: string;
  /** ARIA role. */
  role: string;
  /** Node name (accessible name). */
  name?: string;
}

/**
 * Locate element using two-tier strategy: hint matching → semantic search (Req §3.1).
 *
 * @param elementDescription - Natural language description (e.g., "submit button")
 * @param pageHints - Skill definition's page_hints (optional key_elements)
 * @param snapshot - Current page snapshot (accessibility tree)
 * @returns LocatedElement or null (if both tiers fail)
 */
export async function locateElement(
  elementDescription: string,
  pageHints: SkillDefinition['page_hints'],
  snapshot: BrowserSnapshot
): Promise<LocatedElement | null> {
  // Strategy 1: Hint matching (priority if skill defines key_elements)
  if (pageHints.key_elements) {
    const hintMatch = findByHint(elementDescription, pageHints.key_elements, snapshot);
    if (hintMatch) return hintMatch;
  }

  // Strategy 2: Semantic search fallback (text contains / role matching)
  const semanticMatch = findBySemantic(elementDescription, snapshot);
  if (semanticMatch) return semanticMatch;

  // Both tiers failed → return null (caller returns explicit error, NF-2.3 / AC #5)
  return null;
}

/** Strategy 1: Match by hint (role + text contains). */
function findByHint(
  description: string,
  keyElements: Array<{ description: string; hint: string }>,
  snapshot: BrowserSnapshot
): LocatedElement | null {
  // Find hint matching the description
  const hint = keyElements.find(e =>
    e.description.toLowerCase() === description.toLowerCase()
  );
  if (!hint) return null;

  // Parse hint (simplified: assumes format "role=button, text contains 'Submit'")
  const hintParts = parseHint(hint.hint); // { role?: string, textContains?: string }

  // Search snapshot.refs for matching node
  for (const [ref, node] of Object.entries(snapshot.refs)) {
    if (hintParts.role && node.role !== hintParts.role) continue;
    if (hintParts.textContains && !node.name?.includes(hintParts.textContains)) continue;
    // Match succeeded
    return {
      ref,
      description,
      role: node.role,
      name: node.name,
    };
  }

  return null;
}

/** Strategy 2: Semantic search (text contains / role inference). */
function findBySemantic(
  description: string,
  snapshot: BrowserSnapshot
): LocatedElement | null {
  const lowerDesc = description.toLowerCase();

  // Simple strategy: keyword → role mapping
  let targetRole: string | undefined;
  const roleKeywords = ['按钮', 'button', '输入框', 'input', 'textbox', '链接', 'link'];

  if (lowerDesc.includes('按钮') || lowerDesc.includes('button')) {
    targetRole = 'button';
  } else if (lowerDesc.includes('输入框') || lowerDesc.includes('input') || lowerDesc.includes('textbox')) {
    targetRole = 'textbox';
  } else if (lowerDesc.includes('链接') || lowerDesc.includes('link')) {
    targetRole = 'link';
  }

  // Search snapshot.refs: role match + text contains description keywords (excluding role keywords)
  for (const [ref, node] of Object.entries(snapshot.refs)) {
    if (targetRole && node.role !== targetRole) continue;
    if (containsKeywords(node.name || '', description, roleKeywords)) {
      return {
        ref,
        description,
        role: node.role,
        name: node.name,
      };
    }
  }

  return null;
}

/** Helper: Parse hint string (simplified implementation). */
function parseHint(hint: string): { role?: string; textContains?: string } {
  const result: { role?: string; textContains?: string } = {};
  const parts = hint.split(',').map(s => s.trim());

  for (const part of parts) {
    if (part.startsWith('role=')) {
      result.role = part.substring(5);
    } else if (part.includes('text contains')) {
      const match = part.match(/text contains ['"](.+)['"]/);
      if (match) result.textContains = match[1];
    }
  }

  return result;
}

/** Helper: Check if text contains keywords from description (excluding role keywords). */
function containsKeywords(text: string, description: string, roleKeywords: string[]): boolean {
  const lowerText = text.toLowerCase();
  const lowerDesc = description.toLowerCase();

  // Remove role keywords from description to extract meaningful content keywords
  let contentDesc = lowerDesc;
  for (const roleKw of roleKeywords) {
    contentDesc = contentDesc.replace(roleKw, '');
  }

  // Tokenize remaining content
  const keywords = contentDesc.trim().split(/\s+/).filter(kw => kw.length > 0);

  // If no content keywords remain, match any element (role-only description)
  if (keywords.length === 0) return true;

  // Check if text contains any of the content keywords
  return keywords.some(kw => lowerText.includes(kw));
}
