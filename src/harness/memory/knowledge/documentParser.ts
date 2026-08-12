import { load as loadYaml } from 'js-yaml';

/**
 * A knowledge document attached to a template by a `[[name]]` reference.
 *
 * Domain knowledge — pricing rules, category conventions, whatever the user
 * decides by — as opposed to the template's own content, which is where things
 * are and how data maps onto fields. It lives in `memory/knowledge/`, one flat
 * directory shared across accounts: pricing rules do not belong to a Chrome
 * profile. Which documents apply is decided by the template that references
 * them, so two rule sets are two documents, not one document with a condition
 * in it.
 *
 * `source` is the only frontmatter field, and it is required: where this came
 * from is the one thing a machine cannot supply.
 *
 * `lastChanged` is the file mtime, deliberately not a hand-typed date. A date
 * the user has to remember to bump is a date that eventually lies, and a lying
 * freshness signal is worse than none — the model would weigh it. mtime cannot
 * be forgotten.
 */
export interface KnowledgeDoc {
  /** Document name, matching the `[[name]]` reference and the filename. */
  name: string;
  /** Where this knowledge came from. Required — hand-written, by definition. */
  source: string;
  /** File mtime as YYYY-MM-DD. Not from frontmatter. */
  lastChanged: string;
  /** The document body, frontmatter stripped. */
  body: string;
}

export interface KnowledgeParseResult {
  doc?: KnowledgeDoc;
  error?: string;
}

/** Parse the small frontmatter contract and retain a diagnostic for ingestion. */
export function parseKnowledgeDocumentResult(name: string, content: string, lastChanged: string): KnowledgeParseResult {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match) return { error: 'Knowledge frontmatter must start and end with ---.' };

  let frontmatter: unknown;
  try {
    frontmatter = loadYaml(match[1]);
  } catch (error) {
    return { error: `Knowledge frontmatter YAML could not be parsed: ${errorMessage(error)}` };
  }
  if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) {
    return { error: 'Knowledge frontmatter must be a YAML object containing source.' };
  }
  const source = (frontmatter as Record<string, unknown>).source;
  if (typeof source !== 'string' || !source.trim()) {
    return { error: 'Knowledge frontmatter must contain a non-empty source.' };
  }
  const body = content.slice(match[0].length).trim();
  if (!body) return { error: 'Knowledge document body must not be empty.' };
  return { doc: { name, source: source.trim(), lastChanged, body } };
}

/** Read callers only need whether a document is usable; sync keeps the reason. */
export function parseKnowledgeDocument(name: string, content: string, lastChanged: string): KnowledgeDoc | undefined {
  return parseKnowledgeDocumentResult(name, content, lastChanged).doc;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error.';
}
