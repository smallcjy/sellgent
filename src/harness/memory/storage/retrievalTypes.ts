import type { DenseEmbeddingContract, DenseEmbeddingProvider } from '../../../runtime/llm/client.js';
import type { MemoryEntry } from './memoryStore.js';

export type SparseRetrievalKind = MemoryEntry['kind'] | 'knowledge';

/** A page scope resolved by code before retrieval starts. */
export type SparseRetrievalScope =
  | { origin: string; account: { status: 'identified'; id: string } }
  | { origin: string; account: { status: 'unavailable' } };

export interface SparseRetrievalRequest {
  query: string;
  scope: SparseRetrievalScope;
  kinds: readonly SparseRetrievalKind[];
  limit: number;
}

/** Retrieval metadata only. Knowledge bodies remain behind TemplateStore's evidence boundary. */
export interface SparseCandidate {
  unitId: string;
  parentId: string;
  kind: SparseRetrievalKind;
  lexicalRank: number;
  lexicalScore: number;
  contentHash: string;
  indexHash: string;
  name?: string;
  source?: string;
  lastChanged?: string;
  headingPath?: string[];
  memory?: MemoryEntry;
  /** Stable knowledge chunk ID for late evidence materialization only. */
  knowledgeChunkId?: string;
  /** Internal contextual text for embedding/rerank only; never evidence to inject. */
  retrievalText: string;
}

export interface DenseQuery {
  contract: DenseEmbeddingContract;
  vector: Float32Array;
}

export interface DenseIndexResult {
  status: 'ready' | 'error';
  modelId: string;
  sources: number;
  embedded: number;
  reused: number;
}

/** RRF keeps raw lexical and semantic ranks for diagnostics without mixing score scales. */
export interface HybridCandidate extends Omit<SparseCandidate, 'lexicalRank' | 'lexicalScore'> {
  lexicalRank?: number;
  lexicalScore?: number;
  denseRank?: number;
  denseScore?: number;
  fusedRank: number;
  rrfScore: number;
}

export interface DenseCandidate extends Omit<SparseCandidate, 'lexicalRank' | 'lexicalScore'> {
  denseRank: number;
  denseScore: number;
}

export type RerankDiagnosticStatus = 'selected' | 'empty' | 'reranker_unavailable';
export type RerankDiagnosticReason =
  | 'selected'
  | 'below_relevance_threshold'
  | 'selection_limit'
  | 'reranker_unavailable';

export interface RerankCandidateDiagnostic {
  unitId: string;
  kind: SparseRetrievalKind;
  lexicalRank?: number;
  lexicalScore?: number;
  denseRank?: number;
  denseScore?: number;
  fusedRank?: number;
  rrfScore?: number;
  rerankRank?: number;
  rerankScore?: number;
  decision: 'selected' | 'rejected';
  reason: RerankDiagnosticReason;
}

export interface RerankDiagnostic {
  queryHash: string;
  provider: string;
  model: string;
  version: string;
  policyHash: string;
  status: RerankDiagnosticStatus;
  lexicalCount: number;
  denseCount: number;
  fusedCount: number;
  candidateCount: number;
  rerankedCount: number;
  selectedCount: number;
  retrievalDurationMs: number;
  rerankDurationMs: number;
  durationMs: number;
  cacheHit: boolean;
  candidates: readonly RerankCandidateDiagnostic[];
}
export type { DenseEmbeddingContract, DenseEmbeddingProvider } from '../../../runtime/llm/client.js';
