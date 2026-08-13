import type { RerankResult } from '../../../runtime/llm/client.js';
import type {
  DenseCandidate,
  HybridCandidate,
  RerankCandidateDiagnostic,
  RerankDiagnostic,
  SparseCandidate,
} from '../storage/retrievalTypes.js';

export type RetrievalCandidate = SparseCandidate | HybridCandidate;

export interface RankedCandidates {
  status: RerankDiagnostic['status'];
  scores: ReadonlyMap<string, { rank: number; score: number }>;
  cacheHit: boolean;
  rerankDurationMs: number;
}

export interface CandidateDecision {
  candidate: RetrievalCandidate;
  decision: 'selected' | 'rejected';
  reason: RerankCandidateDiagnostic['reason'];
  rerankRank?: number;
  rerankScore?: number;
}

const TYPE_ORDER: Record<RetrievalCandidate['kind'], number> = {
  site_knowledge: 0,
  working_strategy: 1,
  knowledge: 2,
  route: 3,
};

const TYPE_POOL_WEIGHTS: Record<RetrievalCandidate['kind'], number> = {
  site_knowledge: 8,
  working_strategy: 8,
  knowledge: 12,
  route: 4,
};

const TYPE_RESULT_LIMITS: Record<RetrievalCandidate['kind'], number> = {
  site_knowledge: 2,
  working_strategy: 2,
  knowledge: 3,
  route: 1,
};

/** 将 provider 返回分数转换为稳定全局顺序；结果集合不完整时显式失败，不能静默漏掉候选。 */
export function rankScores(
  candidates: readonly RetrievalCandidate[],
  ranked: readonly RerankResult[],
): ReadonlyMap<string, { rank: number; score: number }> {
  const candidateById = new Map(candidates.map((candidate) => [candidate.unitId, candidate]));
  if (ranked.length !== candidates.length || ranked.some((result) => !candidateById.has(result.unitId))) {
    throw new Error('Rerank result did not cover the retrieval candidate set.');
  }
  const sorted = [...ranked].sort((left, right) => {
    const score = right.score - left.score;
    if (score !== 0) return score;
    const leftCandidate = candidateById.get(left.unitId)!;
    const rightCandidate = candidateById.get(right.unitId)!;
    return fusedOrder(leftCandidate) - fusedOrder(rightCandidate) || left.unitId.localeCompare(right.unitId);
  });
  return new Map(sorted.map((result, index) => [result.unitId, { rank: index + 1, score: result.score }]));
}

/**
 * 在统一 rerank 顺序上施加类型配额、Memory 总量和可信来源限制。reranker 不可用时全部拒绝，
 * 不退回未经语义判断的 sparse/dense 候选注入模型。
 */
export function selectTypedCandidates(
  candidates: readonly RetrievalCandidate[],
  scores: ReadonlyMap<string, { rank: number; score: number }>,
  minScore: number | undefined,
  memoryLimit: number,
  rerankerUnavailable: boolean,
): CandidateDecision[] {
  const selectedByKind: Record<RetrievalCandidate['kind'], number> = {
    site_knowledge: 0, working_strategy: 0, knowledge: 0, route: 0,
  };
  let selectedMemory = 0;
  const ordered = [...candidates].sort((left, right) => {
    const leftScore = scores.get(left.unitId);
    const rightScore = scores.get(right.unitId);
    if (leftScore && rightScore && leftScore.score !== rightScore.score) return rightScore.score - leftScore.score;
    if (leftScore && !rightScore) return -1;
    if (!leftScore && rightScore) return 1;
    const type = TYPE_ORDER[left.kind] - TYPE_ORDER[right.kind];
    return type !== 0 ? type : fusedOrder(left) - fusedOrder(right) || left.unitId.localeCompare(right.unitId);
  });
  return ordered.map((candidate) => {
    const ranked = scores.get(candidate.unitId);
    const rejectedByScore = minScore !== undefined && ranked !== undefined && ranked.score < minScore;
    const authoritativeSource = candidate.kind !== 'knowledge' || !candidate.source?.startsWith('synthetic://');
    const memory = candidate.kind === 'site_knowledge' || candidate.kind === 'working_strategy';
    const withinKind = selectedByKind[candidate.kind] < TYPE_RESULT_LIMITS[candidate.kind];
    const withinMemory = !memory || selectedMemory < memoryLimit;
    const selected = !rerankerUnavailable && !rejectedByScore && authoritativeSource && withinKind && withinMemory;
    if (selected) {
      selectedByKind[candidate.kind]++;
      if (memory) selectedMemory++;
    }
    return {
      candidate,
      decision: selected ? 'selected' : 'rejected',
      reason: selected
        ? 'selected'
        : rerankerUnavailable
          ? 'reranker_unavailable'
          : rejectedByScore
            ? 'below_relevance_threshold'
            : 'selection_limit',
      ...(ranked ? { rerankRank: ranked.rank, rerankScore: ranked.score } : {}),
    };
  });
}

/** 按类型权重确定候选池配额；余数使用稳定类型顺序分配，保证相同输入得到相同结果。 */
export function typePoolLimits(
  total: number,
  kinds: readonly RetrievalCandidate['kind'][],
): Partial<Record<RetrievalCandidate['kind'], number>> {
  const unique = [...new Set(kinds)];
  const weightTotal = unique.reduce((sum, kind) => sum + TYPE_POOL_WEIGHTS[kind], 0);
  if (weightTotal === 0 || total <= 0) return {};
  const limits = Object.fromEntries(unique.map((kind) => [kind, Math.floor(total * TYPE_POOL_WEIGHTS[kind] / weightTotal)])) as Partial<Record<RetrievalCandidate['kind'], number>>;
  let assigned = unique.reduce((sum, kind) => sum + (limits[kind] ?? 0), 0);
  for (const kind of unique.sort((left, right) => {
    const leftRemainder = total * TYPE_POOL_WEIGHTS[left] % weightTotal;
    const rightRemainder = total * TYPE_POOL_WEIGHTS[right] % weightTotal;
    return rightRemainder - leftRemainder || TYPE_ORDER[left] - TYPE_ORDER[right];
  })) {
    if (assigned >= total) break;
    limits[kind] = (limits[kind] ?? 0) + 1;
    assigned++;
  }
  return limits;
}

export function candidateDiagnostic(candidate: RetrievalCandidate): Omit<RerankCandidateDiagnostic, 'decision' | 'reason' | 'rerankRank' | 'rerankScore'> {
  return {
    unitId: candidate.unitId,
    kind: candidate.kind,
    ...(candidate.lexicalRank !== undefined ? { lexicalRank: candidate.lexicalRank } : {}),
    ...(candidate.lexicalScore !== undefined ? { lexicalScore: candidate.lexicalScore } : {}),
    ...('denseRank' in candidate && candidate.denseRank !== undefined ? { denseRank: candidate.denseRank } : {}),
    ...('denseScore' in candidate && candidate.denseScore !== undefined ? { denseScore: candidate.denseScore } : {}),
    ...('fusedRank' in candidate ? { fusedRank: candidate.fusedRank } : {}),
    ...('rrfScore' in candidate ? { rrfScore: candidate.rrfScore } : {}),
  };
}

export function evidenceIdForCandidate(candidate: RetrievalCandidate): string {
  if (candidate.kind === 'knowledge' && candidate.knowledgeChunkId) {
    return `knowledge:${candidate.knowledgeChunkId}`;
  }
  if (candidate.kind === 'route' && candidate.memory) return `route:${candidate.memory.id}`;
  if (candidate.memory) return `memory:${candidate.memory.id}`;
  return candidate.unitId;
}

const PROFILED_RRF_K = 60;

/**
 * 使用固定 k 的 Reciprocal Rank Fusion 合并 sparse 与 dense 名次。只融合顺序而不比较两种
 * score 的数值尺度；并列时先看任一通道的最佳名次，再用稳定 ID 收敛。
 */
export function fuseProfiledCandidates(
  lexical: readonly SparseCandidate[],
  dense: readonly DenseCandidate[],
): HybridCandidate[] {
  const fused = new Map<string, HybridCandidate>();
  for (const candidate of lexical) {
    fused.set(candidate.unitId, {
      ...candidate,
      fusedRank: 0,
      rrfScore: 1 / (PROFILED_RRF_K + candidate.lexicalRank),
    });
  }
  for (const candidate of dense) {
    const prior = fused.get(candidate.unitId);
    if (prior) {
      prior.denseRank = candidate.denseRank;
      prior.denseScore = candidate.denseScore;
      prior.rrfScore += 1 / (PROFILED_RRF_K + candidate.denseRank);
    } else {
      fused.set(candidate.unitId, {
        ...candidate,
        fusedRank: 0,
        rrfScore: 1 / (PROFILED_RRF_K + candidate.denseRank),
      });
    }
  }
  return [...fused.values()]
    .sort((left, right) => {
      const score = right.rrfScore - left.rrfScore;
      if (score !== 0) return score;
      const best = Math.min(left.lexicalRank ?? Infinity, left.denseRank ?? Infinity)
        - Math.min(right.lexicalRank ?? Infinity, right.denseRank ?? Infinity);
      return best !== 0 ? best : left.unitId.localeCompare(right.unitId);
    })
    .map((candidate, index) => ({ ...candidate, fusedRank: index + 1 }));
}

export function fusedOrder(candidate: RetrievalCandidate): number {
  return 'fusedRank' in candidate ? candidate.fusedRank : candidate.lexicalRank;
}

export function candidateStageCounts(candidates: readonly RetrievalCandidate[]): {
  lexicalCount: number;
  denseCount: number;
  fusedCount: number;
} {
  return {
    lexicalCount: candidates.filter((candidate) => candidate.lexicalRank !== undefined).length,
    denseCount: candidates.filter((candidate) => 'denseRank' in candidate && candidate.denseRank !== undefined).length,
    fusedCount: candidates.filter((candidate) => 'fusedRank' in candidate).length,
  };
}
