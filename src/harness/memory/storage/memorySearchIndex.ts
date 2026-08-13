import type { DenseEmbeddingProvider } from './retrievalTypes.js';
import type {
  DenseCandidate,
  RerankDiagnostic,
  SparseCandidate,
  SparseRetrievalRequest,
} from './retrievalTypes.js';

/** 基于 canonical Memory 与知识数据构建、可重建的检索设施。 */
export interface MemorySearchIndex {
  searchSparse(request: SparseRetrievalRequest): Promise<SparseCandidate[]>;
  synchronizeDenseIndex(
    provider: DenseEmbeddingProvider,
    signal?: AbortSignal,
  ): Promise<{ status: 'ready' | 'error'; sources: number; embedded: number; reused: number }>;
  searchDense(
    request: SparseRetrievalRequest,
    dense: { contract: DenseEmbeddingProvider['contract']; vector: Float32Array },
  ): Promise<DenseCandidate[]>;
  recordRerankDiagnostic?(diagnostic: RerankDiagnostic): void;
}
