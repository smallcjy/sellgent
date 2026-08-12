import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { KnowledgeDoc } from './documentParser.js';

/**
 * R2's semantic-chunk contract. `body` is source Markdown only; `indexText`
 * adds deterministic context solely for sparse/dense retrieval.
 */
export interface KnowledgeChunkDraft {
  body: string;
  indexText: string;
  headingPath: string[];
  contextBefore: string;
  contextAfter: string;
  estimatedTokens: number;
}

/** Initial, versioned chunking limits. They intentionally favour whole rules. */
export const KNOWLEDGE_CHUNK_TARGET_TOKENS = 500;
export const KNOWLEDGE_CHUNK_HARD_MAX_TOKENS = 640;
export const KNOWLEDGE_CHUNK_OVERLAP_TOKENS = 64;
export const KNOWLEDGE_CONTEXT_PREFIX_TOKENS = 96;
export const KNOWLEDGE_ADJACENT_CONTEXT_TOKENS = 80;

/**
 * Convert one source document into retrieval-ready chunks without changing its
 * Markdown. The AST supplies only structural boundaries and source offsets;
 * every `body` is sliced from the user's original file.
 */
export function chunkKnowledgeDocument(doc: KnowledgeDoc): KnowledgeChunkDraft[] {
  const sections = markdownSections(doc.body);
  const drafts = sections.flatMap((section) => chunkMarkdownSection(section));
  const contextual = drafts.map((draft) => ({
    ...draft,
    indexText: contextualIndexText(doc, draft.headingPath, draft.body),
  }));

  return contextual.map((draft, index) => ({
    ...draft,
    contextBefore: index === 0 ? '' : trailingContext(contextual[index - 1].body),
    contextAfter: index === contextual.length - 1 ? '' : leadingContext(contextual[index + 1].body),
  }));
}

/**
 * A conservative, deterministic multilingual token estimate for chunking.
 * It deliberately does not bind chunk boundaries to a future embedding model's
 * tokenizer, while avoiding the current English-oriented chars/4 estimate for
 * Chinese source documents.
 */
export function estimateKnowledgeTokens(text: string): number {
  let cjk = 0;
  let latin = 0;
  let punctuation = 0;
  for (const char of text) {
    if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(char)) {
      cjk += 1;
    } else if (/[\p{L}\p{N}_]/u.test(char)) {
      latin += 1;
    } else if (!/\s/u.test(char)) {
      punctuation += 1;
    }
  }
  return cjk + Math.ceil(latin / 4) + Math.ceil(punctuation / 4);
}

interface MarkdownPosition {
  start?: { offset?: number };
  end?: { offset?: number };
}

interface MarkdownNode {
  type: string;
  depth?: number;
  value?: string;
  alt?: string;
  children?: MarkdownNode[];
  position?: MarkdownPosition;
}

interface MarkdownRoot extends MarkdownNode {
  children: MarkdownNode[];
}

interface MarkdownSection {
  headingPath: string[];
  heading: string;
  blocks: string[];
}

interface BareChunk {
  body: string;
  headingPath: string[];
  estimatedTokens: number;
}

function markdownSections(markdown: string): MarkdownSection[] {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown) as unknown as MarkdownRoot;
  const sections: MarkdownSection[] = [];
  let headingPath: string[] = [];
  let current: MarkdownSection = { headingPath, heading: '', blocks: [] };
  sections.push(current);

  for (const node of tree.children) {
    if (node.type === 'heading') {
      const depth = node.depth;
      if (!depth || depth < 1 || depth > 6) throw new Error('Markdown heading has no valid depth.');
      const text = markdownText(node).trim();
      if (!text) throw new Error('Markdown heading has no text.');
      headingPath = [...headingPath.slice(0, depth - 1), text];
      current = { headingPath, heading: markdownSlice(markdown, node), blocks: [] };
      sections.push(current);
      continue;
    }
    current.blocks.push(...semanticBlocks(markdown, node));
  }

  // A parent heading followed immediately by child headings contributes its
  // title to their paths, but is not itself an empty retrieval result.
  return sections.filter((section) => section.blocks.some((block) => block.trim().length > 0));
}

function semanticBlocks(markdown: string, node: MarkdownNode): string[] {
  // A list is the one block type whose children are independently meaningful
  // retrieval units. Keeping each item intact prevents a large list from being
  // cut through the middle merely because the complete list exceeds the cap.
  if (node.type === 'list' && node.children && node.children.length > 0) {
    return node.children.map((child) => markdownSlice(markdown, child));
  }
  return [markdownSlice(markdown, node)];
}

function chunkMarkdownSection(section: MarkdownSection): BareChunk[] {
  const heading = section.heading.trim();
  const headerCost = heading ? estimateKnowledgeTokens(heading) + 4 : 0;
  const blockLimit = Math.max(64, KNOWLEDGE_CHUNK_HARD_MAX_TOKENS - headerCost - 8);
  const blocks = section.blocks.flatMap((block) => splitOversizedBlock(block, blockLimit));
  const chunks: BareChunk[] = [];
  let current: string[] = [];

  const writeCurrent = () => {
    if (current.length === 0) return;
    const body = joinChunkBody(heading, current);
    chunks.push({ body, headingPath: [...section.headingPath], estimatedTokens: estimateKnowledgeTokens(body) });
  };

  for (const block of blocks) {
    if (current.length === 0) {
      current = [block];
      continue;
    }

    const candidate = joinChunkBody(heading, [...current, block]);
    if (
      estimateKnowledgeTokens(candidate) <= KNOWLEDGE_CHUNK_TARGET_TOKENS &&
      estimateKnowledgeTokens(candidate) <= KNOWLEDGE_CHUNK_HARD_MAX_TOKENS
    ) {
      current.push(block);
      continue;
    }

    writeCurrent();
    const overlap = trailingBlocksWithin(current, KNOWLEDGE_CHUNK_OVERLAP_TOKENS);
    current = [...overlap, block];
    if (estimateKnowledgeTokens(joinChunkBody(heading, current)) > KNOWLEDGE_CHUNK_HARD_MAX_TOKENS) {
      current = [block];
    }
  }
  writeCurrent();
  return chunks;
}

function splitOversizedBlock(block: string, maximum: number): string[] {
  if (estimateKnowledgeTokens(block) <= maximum) return [block];
  const lines = block.split('\n');

  if (lines.length > 2 && lines.every((line) => line.trim().startsWith('|'))) {
    return packParts(lines.slice(2), maximum, '\n', lines.slice(0, 2).join('\n'));
  }

  if (lines.length > 2 && /^\s*(```|~~~)/.test(lines[0]) && /^\s*(```|~~~)/.test(lines.at(-1) ?? '')) {
    return packParts(lines.slice(1, -1), maximum, '\n', lines[0], lines.at(-1));
  }

  if (lines.length > 1) return packParts(lines, maximum, '\n');

  const sentences = block.match(/[^。！？.!?]+[。！？.!?]+|[^。！？.!?]+$/g)?.map((part) => part.trim()).filter(Boolean) ?? [block];
  return packParts(sentences, maximum, ' ');
}

function packParts(parts: string[], maximum: number, separator: string, prefix = '', suffix = ''): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  const render = (items: string[]) => [prefix, items.join(separator), suffix].filter(Boolean).join('\n');

  for (const part of parts) {
    if (!part.trim()) continue;
    if (current.length === 0) {
      current = [part];
      continue;
    }
    if (estimateKnowledgeTokens(render([...current, part])) <= maximum) {
      current.push(part);
      continue;
    }
    chunks.push(render(current));
    const overlap = trailingBlocksWithin(current, KNOWLEDGE_CHUNK_OVERLAP_TOKENS);
    current = [...overlap, part];
    if (estimateKnowledgeTokens(render(current)) > maximum) current = [part];
  }
  if (current.length > 0) chunks.push(render(current));
  return chunks.flatMap((chunk) => splitUnbreakableText(chunk, maximum));
}

function splitUnbreakableText(text: string, maximum: number): string[] {
  if (estimateKnowledgeTokens(text) <= maximum) return [text];
  const chars = [...text];
  const chunks: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = start + 1;
    while (end <= chars.length && estimateKnowledgeTokens(chars.slice(start, end).join('')) <= maximum) end += 1;
    const boundedEnd = Math.max(start + 1, end - 1);
    chunks.push(chars.slice(start, boundedEnd).join(''));
    if (boundedEnd >= chars.length) break;
    start = Math.max(start + 1, boundedEnd - knowledgeCharacterOverlap(chars, boundedEnd));
  }
  return chunks;
}

function knowledgeCharacterOverlap(chars: string[], end: number): number {
  let count = 0;
  let start = end;
  while (start > 0 && estimateKnowledgeTokens(chars.slice(start - 1, end).join('')) <= KNOWLEDGE_CHUNK_OVERLAP_TOKENS) {
    start -= 1;
    count += 1;
  }
  return count;
}

function trailingBlocksWithin(blocks: string[], maximum: number): string[] {
  const overlap: string[] = [];
  let used = 0;
  for (const block of [...blocks].reverse()) {
    const cost = estimateKnowledgeTokens(block);
    if (cost > maximum - used) break;
    overlap.unshift(block);
    used += cost;
  }
  return overlap;
}

function joinChunkBody(heading: string, blocks: string[]): string {
  return [heading, ...blocks].filter(Boolean).join('\n\n').trim();
}

function contextualIndexText(doc: KnowledgeDoc, headingPath: readonly string[], body: string): string {
  const lines = [
    `Document: ${doc.name}`,
    `Source: ${doc.source}`,
    ...(headingPath.length > 0 ? [`Section: ${headingPath.join(' > ')}`] : []),
  ];
  const prefix = truncateKnowledgeText(lines.join('\n'), KNOWLEDGE_CONTEXT_PREFIX_TOKENS);
  return `${prefix}\n\n${body}`;
}

function leadingContext(body: string): string {
  return truncateKnowledgeText(body, KNOWLEDGE_ADJACENT_CONTEXT_TOKENS);
}

function trailingContext(body: string): string {
  const chars = [...body];
  let start = chars.length;
  while (start > 0 && estimateKnowledgeTokens(chars.slice(start - 1).join('')) <= KNOWLEDGE_ADJACENT_CONTEXT_TOKENS) start -= 1;
  return `${start > 0 ? '…' : ''}${chars.slice(start).join('')}`;
}

function truncateKnowledgeText(text: string, maximum: number): string {
  if (estimateKnowledgeTokens(text) <= maximum) return text;
  const chars = [...text];
  let end = 0;
  while (end < chars.length && estimateKnowledgeTokens(chars.slice(0, end + 1).join('')) <= maximum) end += 1;
  return `${chars.slice(0, end).join('')}…`;
}

function markdownSlice(markdown: string, node: MarkdownNode): string {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start !== 'number' || typeof end !== 'number' || start < 0 || end < start) {
    throw new Error(`Markdown ${node.type} has no usable source offsets.`);
  }
  return markdown.slice(start, end).trim();
}

function markdownText(node: MarkdownNode): string {
  if (typeof node.value === 'string') return node.value;
  if (typeof node.alt === 'string') return node.alt;
  return node.children?.map(markdownText).join('') ?? '';
}
