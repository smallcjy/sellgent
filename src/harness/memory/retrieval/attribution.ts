import { randomUUID } from 'node:crypto';
import { debugLog } from '../../../runtime/logging/debug.js';
import type { EvidencePack, RetrievalOutcomeStatus } from './evidencePack.js';
import {
  evidenceIdForCandidate,
  fusedOrder,
  type CandidateDecision,
  type RankedCandidates,
  type RetrievalCandidate,
} from './ranking.js';
import {
  sha256,
  type RetrievalAttributionTrace,
  type RetrievalEvidenceAttribution,
  type RetrievalStageName,
  type RetrievalStageSpan,
} from './protocol.js';

export interface AttributionContext {
  trace: RetrievalAttributionTrace;
  round: 1 | 2;
  intentId: string;
}

/**
 * 持有进程内有界的检索归因状态，并记录 evidence 从候选、返回、注入到实际使用的生命周期。
 * 对外回调始终收到快照，避免日志消费者反向修改正在运行的 trace。
 */
export class RetrievalAttribution {
  private readonly traces = new Map<string, RetrievalAttributionTrace>();

  constructor(
    private readonly onTrace?: (trace: RetrievalAttributionTrace) => void,
  ) {}

  begin(query: string): RetrievalAttributionTrace {
    const trace: RetrievalAttributionTrace = {
      retrievalRunId: randomUUID(),
      queryHash: sha256(query),
      startedAt: new Date().toISOString(),
      durationMs: 0,
      criticalPathMs: 0,
      unattributedMs: 0,
      rounds: 1,
      status: 'running',
      abstained: false,
      stages: [],
      evidence: [],
    };
    this.traces.set(trace.retrievalRunId, trace);
    while (this.traces.size > 64) this.traces.delete(this.traces.keys().next().value!);
    this.emit(trace);
    return trace;
  }

  addStage(
    trace: RetrievalAttributionTrace | undefined,
    stage: RetrievalStageName,
    startedAt: number,
    status: RetrievalStageSpan['status'],
    details: Partial<Pick<RetrievalStageSpan, 'round' | 'intentId' | 'providerRetries' | 'cacheHit' | 'fallbackReason'>> = {},
  ): void {
    if (!trace) return;
    trace.stages.push({
      stage,
      startedAt: new Date(startedAt).toISOString(),
      durationMs: Math.max(0, Date.now() - startedAt),
      status,
      providerRetries: details.providerRetries ?? 0,
      cacheHit: details.cacheHit ?? false,
      ...(details.round !== undefined ? { round: details.round } : {}),
      ...(details.intentId ? { intentId: details.intentId } : {}),
      ...(details.fallbackReason ? { fallbackReason: details.fallbackReason } : {}),
    });
  }

  recordCandidates(
    context: AttributionContext,
    candidates: readonly RetrievalCandidate[],
    decisions: readonly CandidateDecision[],
    ranked: RankedCandidates,
  ): void {
    const decisionsById = new Map(decisions.map((item) => [item.candidate.unitId, item]));
    for (const candidate of candidates) {
      const decision = decisionsById.get(candidate.unitId);
      const reranked = ranked.scores.get(candidate.unitId);
      const evidenceId = evidenceIdForCandidate(candidate);
      const existing = context.trace.evidence.find((item) => (
        item.evidenceId === evidenceId && item.retrievalRound === context.round
      ));
      const value: RetrievalEvidenceAttribution = {
        evidenceId,
        kind: candidate.kind,
        retrievalRound: context.round,
        candidateRank: fusedOrder(candidate),
        ...(reranked ? { rerankRank: reranked.rank, rerankScore: reranked.score } : {}),
        returned: existing?.returned ?? false,
        injected: existing?.injected ?? false,
        used: existing?.used ?? false,
        abstained: existing?.abstained ?? false,
        ...(decision?.reason === 'reranker_unavailable'
          ? { fallbackReason: 'reranker_unavailable_no_memory_injection' }
          : {}),
      };
      if (existing) Object.assign(existing, value);
      else context.trace.evidence.push(value);
    }
  }

  markReturned(trace: RetrievalAttributionTrace, pack: EvidencePack): void {
    const returned = new Set([
      ...pack.items.flatMap((item) => item.sourceEvidenceIds),
      ...(pack.routeCandidate ? [pack.routeCandidate.evidenceId] : []),
    ]);
    for (const item of trace.evidence) item.returned = returned.has(item.evidenceId);
  }

  finish(
    trace: RetrievalAttributionTrace,
    status: RetrievalOutcomeStatus,
    rounds: 1 | 2,
    fallbackReason?: string,
  ): void {
    trace.status = status;
    trace.rounds = rounds;
    trace.abstained = status === 'no_reliable_evidence';
    if (fallbackReason) trace.fallbackReason = fallbackReason;
    for (const item of trace.evidence) item.abstained = trace.abstained && !item.returned;
    this.refreshTiming(trace);
    this.emit(trace);
  }

  recordEvidenceLifecycle(
    retrievalRunId: string,
    phase: 'injected' | 'used',
    evidenceIds: readonly string[],
  ): void {
    const trace = this.traces.get(retrievalRunId);
    if (!trace || evidenceIds.length === 0) return;
    const ids = new Set(evidenceIds);
    for (const item of trace.evidence) {
      if (!ids.has(item.evidenceId)) continue;
      if (phase === 'injected') item.injected = true;
      if (phase === 'used' && item.injected) item.used = true;
    }
    this.emit(trace);
  }

  recordRouteValidation(
    retrievalRunId: string | undefined,
    startedAt: number,
    status: RetrievalStageSpan['status'],
    fallbackReason?: string,
  ): void {
    const trace = retrievalRunId ? this.traces.get(retrievalRunId) : undefined;
    this.addStage(trace, 'route_validation', startedAt, status, {
      ...(fallbackReason ? { fallbackReason } : {}),
    });
    if (!trace) return;
    this.refreshTiming(trace);
    this.emit(trace);
  }

  private refreshTiming(trace: RetrievalAttributionTrace): void {
    trace.durationMs = Math.max(0, Date.now() - Date.parse(trace.startedAt));
    trace.criticalPathMs = trace.stages
      .filter((stage) => stage.stage === 'planner' || stage.stage === 'round_wall' || stage.stage === 'route_validation')
      .reduce((sum, stage) => sum + stage.durationMs, 0);
    trace.unattributedMs = Math.max(0, trace.durationMs - trace.criticalPathMs);
  }

  private emit(trace: RetrievalAttributionTrace): void {
    const snapshot = structuredClone(trace);
    this.onTrace?.(snapshot);
    debugLog(`[retrieval-attribution] ${JSON.stringify(snapshot)}`);
  }
}
