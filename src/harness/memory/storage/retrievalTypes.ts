import type { DenseEmbeddingContract } from '../../../runtime/llm/client.js';
import type { MemoryEntry } from './memoryStore.js';

export type SparseRetrievalKind = MemoryEntry['kind'] | 'knowledge';

/** 检索开始前由确定性代码解析的页面作用域。 */
export type SparseRetrievalScope =
  | { origin: string; account: { status: 'identified'; id: string } }
  | { origin: string; account: { status: 'unavailable' } };

export interface SparseRetrievalRequest {
  query: string;
  scope: SparseRetrievalScope;
  kinds: readonly SparseRetrievalKind[];
  limit: number;
}

/** 仅检索元数据；知识正文保留在 KnowledgeStore 的 evidence 边界之后。 */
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
  /** 稳定知识分块 ID，仅用于后置 evidence 实体化。 */
  knowledgeChunkId?: string;
  /** 仅供 embedding/rerank 的内部上下文文本，绝不能作为 evidence 注入。 */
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

/** RRF 保留原始 lexical/semantic rank 供诊断，不混合两种 score 尺度。 */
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
