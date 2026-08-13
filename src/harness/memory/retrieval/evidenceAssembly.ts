import type { MemoryEntry } from '../storage/memoryStore.js';
import type { KnowledgeEvidenceChunk } from '../knowledge/knowledgeStore.js';
import type {
  EvidenceItem,
  EvidencePack,
  EvidenceRouteCandidate,
  RetrievalOutcomeStatus,
} from './evidencePack.js';
import {
  sha256,
  uniqueRounds,
  uniqueStrings,
  type ControllerKind,
  type ControllerEvidence,
  type EvidenceConflict,
} from './protocol.js';

export function mergeControllerEvidence(items: readonly ControllerEvidence[]): ControllerEvidence[] {
  const merged = new Map<string, ControllerEvidence>();
  for (const item of items) {
    const key = `${item.kind}:${item.source}:${item.contentHash}`;
    const prior = merged.get(key);
    if (!prior) {
      merged.set(key, {
        ...item,
        intentIds: uniqueStrings(item.intentIds),
        retrievalRounds: uniqueRounds(item.retrievalRounds),
      });
      continue;
    }
    prior.intentIds = uniqueStrings([...prior.intentIds, ...item.intentIds]);
    prior.retrievalRounds = uniqueRounds([...prior.retrievalRounds, ...item.retrievalRounds]);
  }
  return [...merged.values()];
}

/** 创建显式“无可靠证据”结果；空结果也必须携带 retrievalRunId，供生命周期归因闭合。 */
export function emptyEvidencePack(retrievalRunId: string): EvidencePack {
  return {
    retrievalRunId,
    status: 'no_reliable_evidence',
    rounds: 1,
    items: [],
    conflicts: [],
  };
}

/**
 * 将 Controller 内部候选实体化为 Kernel 可见的 EvidencePack。route 正文在此刻意分离，
 * 只有后续实时 landmark 校验通过后才可注入；相邻知识块仅在不跨冲突边界时合并。
 */
export function buildEvidencePack(
  retrievalRunId: string,
  selected: readonly ControllerEvidence[],
  conflicts: readonly EvidenceConflict[],
  status: RetrievalOutcomeStatus,
  rounds: 1 | 2,
): EvidencePack {
  const conflictIds = new Set(conflicts.flatMap((conflict) => conflict.evidenceIds));
  const visible = selected.filter((item): item is ControllerEvidence & { kind: Exclude<ControllerKind, 'route'> } => (
    item.kind !== 'route'
  ));
  const items = coalesceAdjacentKnowledge(
    dedupePackItems(visible.map(evidenceItem)),
    conflictIds,
  );
  const route = selected.find((item) => item.kind === 'route');
  return {
    retrievalRunId,
    status,
    rounds,
    items,
    conflicts: conflicts.map((conflict) => ({
      claim: conflict.claim,
      evidenceIds: [...conflict.evidenceIds],
      reason: conflict.reason,
    })),
    ...(route ? { routeCandidate: routeCandidate(route) } : {}),
  };
}

function evidenceItem(evidence: ControllerEvidence & { kind: Exclude<ControllerKind, 'route'> }): EvidenceItem {
  const rounds = uniqueRounds(evidence.retrievalRounds);
  const knowledge = evidence.kind === 'knowledge';
  return {
    evidenceId: evidence.evidenceId,
    kind: evidence.kind,
    source: evidence.source,
    contentHash: evidence.contentHash,
    retrievalRound: rounds[0]!,
    retrievalRounds: rounds,
    body: evidence.text,
    ...(evidence.name ? { documentName: evidence.name } : {}),
    ...(evidence.lastChanged ? { lastChanged: evidence.lastChanged } : {}),
    ...(evidence.headingPath?.length ? { headingPaths: [[...evidence.headingPath]] } : {}),
    sourceEvidenceIds: [evidence.evidenceId],
    sourceContentHashes: [evidence.contentHash],
    ...(knowledge && evidence.knowledgeChunkId ? { sourceChunkIds: [evidence.knowledgeChunkId] } : {}),
    ...(knowledge && evidence.ordinal !== undefined
      ? { ordinalRange: { start: evidence.ordinal, end: evidence.ordinal } }
      : {}),
  };
}

function routeCandidate(evidence: ControllerEvidence): EvidenceRouteCandidate {
  const rounds = uniqueRounds(evidence.retrievalRounds);
  return {
    evidenceId: evidence.evidenceId,
    source: evidence.source,
    contentHash: evidence.contentHash,
    retrievalRound: rounds[0]!,
    retrievalRounds: rounds,
  };
}

function dedupePackItems(items: readonly EvidenceItem[]): EvidenceItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = `${item.kind}:${item.source}:${item.contentHash}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function coalesceAdjacentKnowledge(
  items: readonly EvidenceItem[],
  conflictIds: ReadonlySet<string>,
): EvidenceItem[] {
  const groups = new Map<string, Array<{ item: EvidenceItem; position: number }>>();
  const standalone: Array<{ item: EvidenceItem; position: number }> = [];
  items.forEach((item, position) => {
    if (item.kind !== 'knowledge' || !item.documentName || !item.ordinalRange) {
      standalone.push({ item, position });
      return;
    }
    const key = `${item.source}\u0000${item.documentName}`;
    const group = groups.get(key) ?? [];
    group.push({ item, position });
    groups.set(key, group);
  });

  for (const group of groups.values()) {
    const sorted = [...group].sort((left, right) => (
      left.item.ordinalRange!.start - right.item.ordinalRange!.start || left.position - right.position
    ));
    let pending = sorted[0];
    for (const next of sorted.slice(1)) {
      const merged = pending && mergeAdjacentKnowledgeItems(pending.item, next.item, conflictIds);
      if (merged) {
        pending = { item: merged, position: Math.min(pending.position, next.position) };
        continue;
      }
      if (pending) standalone.push(pending);
      pending = next;
    }
    if (pending) standalone.push(pending);
  }
  return standalone
    .sort((left, right) => left.position - right.position || left.item.evidenceId.localeCompare(right.item.evidenceId))
    .map(({ item }) => item);
}

function mergeAdjacentKnowledgeItems(
  left: EvidenceItem,
  right: EvidenceItem,
  conflictIds: ReadonlySet<string>,
): EvidenceItem | undefined {
  // 只有同文档、连续序号、相同标题路径且未参与冲突的块才可合并，避免改变证据语义边界。
  if (
    left.kind !== 'knowledge' || right.kind !== 'knowledge' ||
    left.source !== right.source || left.documentName !== right.documentName ||
    !left.ordinalRange || !right.ordinalRange ||
    left.ordinalRange.end + 1 !== right.ordinalRange.start ||
    left.sourceEvidenceIds.some((id) => conflictIds.has(id)) ||
    right.sourceEvidenceIds.some((id) => conflictIds.has(id)) ||
    !sameHeadingPaths(left.headingPaths, right.headingPaths)
  ) return undefined;

  const leftBlocks = markdownBlocks(left.body);
  const rightBlocks = markdownBlocks(right.body);
  const rightWithoutRepeatedHeading = stripRepeatedHeading(leftBlocks, rightBlocks);
  const overlap = trailingBlockOverlap(leftBlocks, rightWithoutRepeatedHeading);
  if (overlap.length === 0) return undefined;

  const mergedBlocks = [...leftBlocks, ...rightWithoutRepeatedHeading.slice(overlap.length)];
  const sourceEvidenceIds = [...left.sourceEvidenceIds, ...right.sourceEvidenceIds];
  const sourceContentHashes = [...left.sourceContentHashes, ...right.sourceContentHashes];
  const sourceChunkIds = [...left.sourceChunkIds ?? [], ...right.sourceChunkIds ?? []];
  const body = mergedBlocks.join('\n\n');
  const contentHash = sha256(body);
  return {
    evidenceId: `knowledge-merged:${sha256(JSON.stringify({ sourceEvidenceIds, sourceContentHashes, version: 'markdown-block-overlap-v1' })).slice(0, 32)}`,
    kind: 'knowledge',
    source: left.source,
    contentHash,
    retrievalRound: Math.min(left.retrievalRound, right.retrievalRound) as 1 | 2,
    retrievalRounds: uniqueRounds([...left.retrievalRounds, ...right.retrievalRounds]),
    body,
    documentName: left.documentName,
    ...(left.lastChanged ? { lastChanged: left.lastChanged } : {}),
    ...(left.headingPaths ? { headingPaths: left.headingPaths.map((path) => [...path]) } : {}),
    sourceEvidenceIds,
    sourceContentHashes,
    ...(sourceChunkIds.length > 0 ? { sourceChunkIds } : {}),
    ordinalRange: { start: left.ordinalRange.start, end: right.ordinalRange.end },
  };
}

function markdownBlocks(body: string): string[] {
  return body.trim().split(/\n\s*\n/u).map((block) => block.trim()).filter(Boolean);
}

function stripRepeatedHeading(left: readonly string[], right: readonly string[]): string[] {
  if (left.length === 0 || right.length === 0) return [...right];
  const heading = left[0]!;
  return normalizeMarkdownBlock(heading).startsWith('#') && normalizeMarkdownBlock(heading) === normalizeMarkdownBlock(right[0]!)
    ? right.slice(1)
    : [...right];
}

function trailingBlockOverlap(left: readonly string[], right: readonly string[]): string[] {
  const maximum = Math.min(left.length, right.length);
  for (let size = maximum; size >= 1; size--) {
    const leftTail = left.slice(-size).map(normalizeMarkdownBlock);
    const rightHead = right.slice(0, size).map(normalizeMarkdownBlock);
    if (leftTail.every((block, index) => block === rightHead[index])) return right.slice(0, size);
  }
  return [];
}

function normalizeMarkdownBlock(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

function sameHeadingPaths(left: readonly string[][] | undefined, right: readonly string[][] | undefined): boolean {
  return JSON.stringify(left ?? []) === JSON.stringify(right ?? []);
}

export function memoryEvidence(entry: MemoryEntry, intentId: string, round: 1 | 2): ControllerEvidence {
  return {
    evidenceId: `memory:${entry.id}`,
    kind: entry.kind,
    text: entry.text,
    source: entry.account ? `${entry.origin} / account ${entry.account}` : entry.origin,
    contentHash: sha256(JSON.stringify({ kind: entry.kind, text: entry.text, trigger: entry.trigger ?? '' })),
    intentIds: [intentId],
    retrievalRounds: [round],
    memory: entry,
  };
}

export function routeEvidence(entry: MemoryEntry, intentId: string, round: 1 | 2): ControllerEvidence {
  const route = entry.route;
  return {
    evidenceId: `route:${entry.id}`,
    kind: 'route',
    text: route ? `Goal: ${route.goal}\nPath: ${route.path}` : entry.text,
    source: entry.account ? `${entry.origin} / account ${entry.account}` : entry.origin,
    contentHash: sha256(JSON.stringify(route ?? entry.text)),
    intentIds: [intentId],
    retrievalRounds: [round],
    memory: entry,
  };
}

export function knowledgeEvidence(chunk: KnowledgeEvidenceChunk, intentId: string, round: 1 | 2): ControllerEvidence {
  return {
    evidenceId: `knowledge:${chunk.id}`,
    kind: 'knowledge',
    name: chunk.name,
    text: chunk.body,
    source: chunk.source,
    lastChanged: chunk.lastChanged,
    headingPath: chunk.headingPath,
    contentHash: chunk.contentHash,
    intentIds: [intentId],
    retrievalRounds: [round],
    ordinal: chunk.ordinal,
    knowledgeChunkId: chunk.id,
  };
}
