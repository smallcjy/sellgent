import type { DenseEmbeddingProvider } from './retrievalTypes.js';
import type {
  DenseCandidate,
  HybridCandidate,
  RerankDiagnostic,
  SparseCandidate,
  SparseRetrievalRequest,
} from './retrievalTypes.js';

/** Rebuildable retrieval facilities over canonical memory and knowledge data. */
export interface MemorySearchIndex {
  searchSparse(request: SparseRetrievalRequest): Promise<SparseCandidate[]>;
  synchronizeDenseIndex(
    provider: DenseEmbeddingProvider,
    signal?: AbortSignal,
  ): Promise<{ status: 'ready' | 'error'; sources: number; embedded: number; reused: number }>;
  searchHybrid(
    request: SparseRetrievalRequest,
    dense?: { contract: DenseEmbeddingProvider['contract']; vector: Float32Array },
  ): Promise<HybridCandidate[]>;
  searchDense?(
    request: SparseRetrievalRequest,
    dense: { contract: DenseEmbeddingProvider['contract']; vector: Float32Array },
  ): Promise<DenseCandidate[]>;
  recordRerankDiagnostic?(diagnostic: RerankDiagnostic): void;
}
