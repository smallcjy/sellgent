/**
 * 定义 Retrieval planner、deterministic retrieval 与 evidence judge 之间的有界协议，
 * 并集中执行外部模型输出的解析、去重、长度限制和 fail-closed 降级。
 */
import { createHash } from 'node:crypto';
import type { MemoryEntry } from '../storage/memoryStore.js';
import type { RetrievalOutcomeStatus } from './evidencePack.js';
import type { RetrievalCandidate } from './ranking.js';

export type ControllerKind = RetrievalCandidate['kind'];

export type RewriteReason = 'identity' | 'synonym_expansion' | 'colloquial_normalization' | 'intent_split';

export type Relevance = 'direct' | 'partial' | 'irrelevant';

export type Support = 'supports' | 'contradicts' | 'mentions_only' | 'not_applicable';

export type Sufficiency = 'sufficient' | 'insufficient' | 'conflict';

/** Planner 生成的单个独立证据需求；exactTerms 必须能在原请求中找到。 */
export interface RetrievalIntent {
  intentId: string;
  question: string;
  query: string;
  kinds: ControllerKind[];
  exactTerms: string[];
  requiredEvidence: string;
  rewriteReason: RewriteReason;
}

/** 一次最多三个 intent 的有界检索计划，版本字段用于拒绝不兼容的模型输出。 */
export interface RetrievalPlan {
  version: 'retrieval-plan-v1';
  intents: RetrievalIntent[];
}

/**
 * Controller 内部证据表示，可携带持久对象用于后续实体化；跨入 Kernel 前必须转换为
 * EvidencePack，不能把 retrievalText 或未验证 route 直接注入模型。
 */
export interface ControllerEvidence {
  evidenceId: string;
  kind: ControllerKind;
  text: string;
  source: string;
  contentHash: string;
  intentIds: string[];
  retrievalRounds: Array<1 | 2>;
  name?: string;
  lastChanged?: string;
  headingPath?: string[];
  ordinal?: number;
  knowledgeChunkId?: string;
  memory?: MemoryEntry;
}

/** Judge 对单个候选的结构化裁决；只接受本轮已提供的 evidenceId。 */
export interface EvidenceDecision {
  evidenceId: string;
  relevance: Relevance;
  support: Support;
  reason: string;
}

export interface IntentAssessment {
  intentId: string;
  evidence: EvidenceDecision[];
  sufficiency: Sufficiency;
  selectedEvidenceIds: string[];
  missingEvidence: string[];
}

export interface EvidenceConflict {
  claim: string;
  evidenceIds: string[];
  reason: string;
}

export interface EvidenceAssessment {
  status: Sufficiency;
  intents: IntentAssessment[];
  conflicts: EvidenceConflict[];
  retryPlan?: RetrievalPlan;
}

/** 单轮 Controller 的诊断快照，不包含候选正文。 */
export interface ControllerRoundDiagnostic {
  round: 1 | 2;
  queries: Array<{ intentId: string; query: string; kinds: ControllerKind[] }>;
  candidateIds: string[];
  assessment: EvidenceAssessment;
}


/** 完整检索运行的有界诊断，记录重试理由和最终 fail-closed 状态。 */
export interface RetrievalControllerDiagnostic {
  originalNeed: string;
  plan: RetrievalPlan;
  rounds: ControllerRoundDiagnostic[];
  retry: { attempted: boolean; reason: string };
  finalStatus: RetrievalOutcomeStatus;
}

export type RetrievalStageName =
  | 'planner'
  | 'query_embedding'
  | 'scoped_sparse_retrieval'
  | 'scoped_dense_retrieval'
  | 'rrf'
  | 'rerank'
  | 'knowledge_materialization'
  | 'evidence_judge'
  | 'route_validation'
  | 'round_wall';

/** 单个检索阶段的时延与降级元数据，不持久化 query 或 evidence 正文。 */
export interface RetrievalStageSpan {
  stage: RetrievalStageName;
  round?: 1 | 2;
  intentId?: string;
  startedAt: string;
  durationMs: number;
  status: 'ok' | 'empty' | 'fallback' | 'error' | 'cache_hit';
  providerRetries: number;
  cacheHit: boolean;
  fallbackReason?: string;
}

export interface RetrievalEvidenceAttribution {
  evidenceId: string;
  kind: ControllerKind;
  retrievalRound: 1 | 2;
  candidateRank?: number;
  rerankRank?: number;
  rerankScore?: number;
  returned: boolean;
  injected: boolean;
  used: boolean;
  abstained: boolean;
  fallbackReason?: string;
}

/**
 * evidence 从候选到 returned、injected、used 的归因轨迹；布尔状态只能单向推进，未注入的
 * evidence 不能记为 used。
 */
export interface RetrievalAttributionTrace {
  retrievalRunId: string;
  queryHash: string;
  startedAt: string;
  durationMs: number;
  criticalPathMs: number;
  unattributedMs: number;
  rounds: 1 | 2;
  status: RetrievalOutcomeStatus | 'running';
  abstained: boolean;
  fallbackReason?: string;
  stages: RetrievalStageSpan[];
  evidence: RetrievalEvidenceAttribution[];
}

const MAX_CONTROLLER_INTENTS = 3;

export const MAX_CONTROLLER_ROUNDS = 2;

export const MAX_CONTROLLER_EVIDENCE_PER_INTENT = 6;

const MAX_EXACT_TERMS = 8;

const MAX_QUERY_CHARS = 500;

const MAX_REASON_CHARS = 240;

const NEAR_DUPLICATE_QUERY_THRESHOLD = 0.85;

const CONTROLLER_KINDS: readonly ControllerKind[] = ['site_knowledge', 'working_strategy', 'knowledge', 'route'];

const REWRITE_REASONS: readonly RewriteReason[] = ['identity', 'synonym_expansion', 'colloquial_normalization', 'intent_split'];

const RELEVANCE_VALUES: readonly Relevance[] = ['direct', 'partial', 'irrelevant'];

const SUPPORT_VALUES: readonly Support[] = ['supports', 'contradicts', 'mentions_only', 'not_applicable'];

const SUFFICIENCY_VALUES: readonly Sufficiency[] = ['sufficient', 'insufficient', 'conflict'];

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

export function uniqueRounds(values: readonly (1 | 2)[]): Array<1 | 2> {
  return [...new Set(values)].sort((left, right) => left - right) as Array<1 | 2>;
}

export function diagnosticQueries(plan: RetrievalPlan): ControllerRoundDiagnostic['queries'] {
  return plan.intents.map((intent) => ({
    intentId: intent.intentId,
    query: intent.query,
    kinds: intent.kinds,
  }));
}

export function missingEvidenceSummary(assessment: EvidenceAssessment): string {
  const missing = uniqueStrings(assessment.intents.flatMap((intent) => intent.missingEvidence));
  return missing.length > 0
    ? singleLine(missing.join('; '), MAX_REASON_CHARS)
    : 'first-round evidence did not support every intent';
}

export function validRetryPlan(
  retryPlan: RetrievalPlan | undefined,
  original: RetrievalPlan,
): RetrievalPlan | undefined {
  if (!retryPlan) return undefined;
  const originalById = new Map(original.intents.map((intent) => [intent.intentId, intent]));
  const intents = retryPlan.intents.flatMap((intent) => {
    const prior = originalById.get(intent.intentId);
    if (!prior) return [];
    const kinds = uniqueKinds(intent.kinds);
    if (kinds.length === 0) return [];
    return [{
      ...intent,
      question: prior.question,
      requiredEvidence: prior.requiredEvidence,
      kinds,
      exactTerms: uniqueStrings([...prior.exactTerms, ...intent.exactTerms]).slice(0, MAX_EXACT_TERMS),
    }];
  });
  return intents.length > 0 ? { version: 'retrieval-plan-v1', intents } : undefined;
}

export function fallbackRetryPlan(
  assessment: EvidenceAssessment,
  original: RetrievalPlan,
): RetrievalPlan | undefined {
  const assessmentById = new Map(assessment.intents.map((intent) => [intent.intentId, intent]));
  const intents = original.intents.flatMap((intent): RetrievalIntent[] => {
    const judged = assessmentById.get(intent.intentId);
    if (!judged || judged.sufficiency !== 'insufficient') return [];
    const missing = judged.missingEvidence.length > 0
      ? judged.missingEvidence.join(' ')
      : 'direct source evidence for the required answer';
    const kinds = intent.kinds.some((kind) => kind === 'site_knowledge' || kind === 'knowledge')
      ? uniqueKinds([...intent.kinds, 'knowledge'])
      : intent.kinds;
    return [{
      ...intent,
      query: singleLine(`${intent.query} ${missing}`, MAX_QUERY_CHARS),
      kinds,
      rewriteReason: 'synonym_expansion',
    }];
  });
  return intents.length > 0 ? { version: 'retrieval-plan-v1', intents } : undefined;
}

export function materiallyDifferentPlan(first: RetrievalPlan, second: RetrievalPlan): boolean {
  const firstById = new Map(first.intents.map((intent) => [intent.intentId, intent]));
  return second.intents.some((intent) => {
    const prior = firstById.get(intent.intentId);
    if (!prior) return false;
    const kindsChanged = intent.kinds.some((kind) => !prior.kinds.includes(kind))
      || prior.kinds.some((kind) => !intent.kinds.includes(kind));
    return kindsChanged || !nearDuplicateQuery(prior.query, intent.query);
  });
}

export function outcomeStatus(assessment: EvidenceAssessment): RetrievalOutcomeStatus {
  if (assessment.status === 'conflict') return 'conflict';
  return assessment.status === 'sufficient' ? 'reliable_evidence' : 'no_reliable_evidence';
}

export function selectedEvidenceIds(
  assessment: EvidenceAssessment,
  status: RetrievalOutcomeStatus,
): ReadonlySet<string> {
  if (status === 'no_reliable_evidence') return new Set();
  const selected = assessment.intents.flatMap((intent) => intent.selectedEvidenceIds);
  const conflicts = assessment.conflicts.flatMap((conflict) => conflict.evidenceIds);
  return new Set(status === 'conflict' ? [...selected, ...conflicts] : selected);
}

export function evidenceName(evidence: ControllerEvidence): string {
  return evidence.name ?? evidence.source;
}

export function parseRetrievalPlan(
  text: string,
  originalNeed: string,
  allowedIntentIds?: ReadonlySet<string>,
): RetrievalPlan | undefined {
  const parsed = parseJsonObject(text);
  if (!parsed || !Array.isArray(parsed.intents)) return undefined;
  const intents = parsed.intents.slice(0, MAX_CONTROLLER_INTENTS).flatMap((raw, index) => {
    if (!isRecord(raw)) return [];
    const providedId = boundedString(raw.intentId, 80);
    const intentId = providedId || `intent-${index + 1}`;
    if (allowedIntentIds && !allowedIntentIds.has(intentId)) return [];
    const question = boundedString(raw.question, MAX_QUERY_CHARS);
    const rawQuery = boundedString(raw.query, MAX_QUERY_CHARS);
    const requiredEvidence = boundedString(raw.requiredEvidence, MAX_REASON_CHARS);
    if (!question || !rawQuery || !requiredEvidence) return [];
    const kinds = arrayStrings(raw.kinds)
      .filter((kind): kind is ControllerKind => CONTROLLER_KINDS.includes(kind as ControllerKind));
    if (kinds.length === 0) return [];
    const exactTerms = uniqueStrings(arrayStrings(raw.exactTerms).filter((term) => (
      term.length > 0 && normalizeText(originalNeed).includes(normalizeText(term))
    ))).slice(0, MAX_EXACT_TERMS);
    let query = rawQuery;
    for (const exactTerm of exactTerms) {
      if (!normalizeText(query).includes(normalizeText(exactTerm))) query += ` ${exactTerm}`;
    }
    const rewriteReason = REWRITE_REASONS.includes(raw.rewriteReason as RewriteReason)
      ? raw.rewriteReason as RewriteReason
      : 'identity';
    return [{
      intentId,
      question,
      query: singleLine(query, MAX_QUERY_CHARS),
      kinds: uniqueKinds(kinds),
      exactTerms,
      requiredEvidence,
      rewriteReason,
    }];
  });
  const deduped = dedupeIntents(intents);
  return deduped.length > 0 ? { version: 'retrieval-plan-v1', intents: deduped } : undefined;
}

export function identityPlan(query: string): RetrievalPlan {
  const need = singleLine(query, MAX_QUERY_CHARS) || 'current task evidence';
  return {
    version: 'retrieval-plan-v1',
    intents: [{
      intentId: 'intent-1',
      question: need,
      query: need,
      kinds: ['site_knowledge', 'working_strategy', 'knowledge'],
      exactTerms: [],
      requiredEvidence: 'Evidence that directly supports the stated retrieval need.',
      rewriteReason: 'identity',
    }],
  };
}

export function controllerEvidenceForJudge(evidence: ControllerEvidence): Omit<ControllerEvidence, 'memory'> {
  const { memory: _memory, ...safe } = evidence;
  return safe;
}

export function parseEvidenceAssessment(
  text: string,
  originalNeed: string,
  plan: RetrievalPlan,
  evidence: readonly ControllerEvidence[],
  allowRetry: boolean,
): EvidenceAssessment {
  const parsed = parseJsonObject(text);
  if (!parsed || !Array.isArray(parsed.intents)) return unavailableAssessment(plan, evidence);
  const evidenceById = new Map(evidence.map((item) => [item.evidenceId, item]));
  const rawByIntent = new Map(parsed.intents.flatMap((raw) => (
    isRecord(raw) && typeof raw.intentId === 'string' ? [[raw.intentId, raw] as const] : []
  )));
  const intents = plan.intents.map((planned): IntentAssessment => {
    const raw = rawByIntent.get(planned.intentId);
    if (!raw) return insufficientIntent(planned.intentId, 'The judge did not assess this intent.');
    const decisions = (Array.isArray(raw.evidence) ? raw.evidence : []).flatMap((item): EvidenceDecision[] => {
      if (!isRecord(item)) return [];
      const evidenceId = boundedString(item.evidenceId, 160);
      const candidate = evidenceById.get(evidenceId);
      if (!candidate || !candidate.intentIds.includes(planned.intentId)) return [];
      if (!RELEVANCE_VALUES.includes(item.relevance as Relevance)) return [];
      if (!SUPPORT_VALUES.includes(item.support as Support)) return [];
      return [{
        evidenceId,
        relevance: item.relevance as Relevance,
        support: item.support as Support,
        reason: boundedString(item.reason, MAX_REASON_CHARS) || 'No reason supplied.',
      }];
    });
    const decisionById = new Map(decisions.map((decision) => [decision.evidenceId, decision]));
    const selectedEvidenceIds = uniqueStrings(arrayStrings(raw.selectedEvidenceIds)).filter((id) => {
      const decision = decisionById.get(id);
      return decision?.support === 'supports' && decision.relevance !== 'irrelevant';
    });
    const missingEvidence = arrayStrings(raw.missingEvidence)
      .map((item) => singleLine(item, MAX_REASON_CHARS))
      .filter(Boolean)
      .slice(0, 6);
    const requested = SUFFICIENCY_VALUES.includes(raw.sufficiency as Sufficiency)
      ? raw.sufficiency as Sufficiency
      : 'insufficient';
    const sufficiency = requested === 'sufficient' && selectedEvidenceIds.length === 0
      ? 'insufficient'
      : requested;
    return { intentId: planned.intentId, evidence: decisions, sufficiency, selectedEvidenceIds, missingEvidence };
  });
  const conflicts = (Array.isArray(parsed.conflicts) ? parsed.conflicts : []).flatMap((raw): EvidenceConflict[] => {
    if (!isRecord(raw)) return [];
    const evidenceIds = uniqueStrings(arrayStrings(raw.evidenceIds)).filter((id) => evidenceById.has(id));
    if (evidenceIds.length < 2) return [];
    const supportedConflict = intents.some((intent) => {
      const decisions = new Map(intent.evidence.map((item) => [item.evidenceId, item]));
      if (!evidenceIds.every((id) => decisions.has(id))) return false;
      const supports = evidenceIds.some((id) => decisions.get(id)?.support === 'supports');
      const contradicts = evidenceIds.some((id) => decisions.get(id)?.support === 'contradicts');
      return supports && contradicts;
    });
    if (!supportedConflict) return [];
    return [{
      claim: boundedString(raw.claim, MAX_REASON_CHARS) || 'Conflicting claim',
      evidenceIds,
      reason: boundedString(raw.reason, MAX_REASON_CHARS) || 'Supplied evidence disagrees.',
    }];
  });
  const allSufficient = intents.length === plan.intents.length
    && intents.every((intent) => intent.sufficiency === 'sufficient' && intent.selectedEvidenceIds.length > 0);
  const status: Sufficiency = conflicts.length > 0
    ? 'conflict'
    : allSufficient ? 'sufficient' : 'insufficient';
  const retryPlan = allowRetry && status === 'insufficient' && isRecord(parsed.retryPlan)
    ? parseRetrievalPlan(JSON.stringify(parsed.retryPlan), originalNeed, new Set(plan.intents.map((intent) => intent.intentId)))
    : undefined;
  return { status, intents, conflicts, ...(retryPlan ? { retryPlan } : {}) };
}

/**
 * 语义冲突的主要判断权属于 judge；这里的确定性兜底只覆盖无歧义文本：同一 intent 下两个
 * 独立来源的知识句仅相差助动词后的 `not`。它不推断领域含义，也不尝试裁决哪一方正确。
 */
export function addExplicitNegationConflicts(
  assessment: EvidenceAssessment,
  evidence: readonly ControllerEvidence[],
): EvidenceAssessment {
  const derived = explicitNegationConflicts(evidence);
  if (derived.length === 0) return assessment;

  const existing = new Set(assessment.conflicts.map((conflict) => (
    [...conflict.evidenceIds].sort().join('\u0000')
  )));
  const conflicts = [...assessment.conflicts];
  for (const conflict of derived) {
    const key = [...conflict.evidenceIds].sort().join('\u0000');
    if (existing.has(key)) continue;
    existing.add(key);
    conflicts.push(conflict);
  }
  if (conflicts.length === assessment.conflicts.length) return assessment;

  const conflictingIds = new Set(conflicts.flatMap((conflict) => conflict.evidenceIds));
  const intents = assessment.intents.map((intent) => {
    const candidates = evidence.filter((item) => (
      item.intentIds.includes(intent.intentId) && conflictingIds.has(item.evidenceId)
    ));
    if (candidates.length < 2) return intent;
    const decisions = new Map(intent.evidence.map((item) => [item.evidenceId, item]));
    for (const [index, candidate] of candidates.entries()) {
      decisions.set(candidate.evidenceId, {
        evidenceId: candidate.evidenceId,
        relevance: 'direct',
        support: index === 0 ? 'supports' : 'contradicts',
        reason: 'Deterministic exact-negation check found an independently sourced opposing statement.',
      });
    }
    return {
      ...intent,
      evidence: [...decisions.values()],
      sufficiency: 'conflict' as const,
      selectedEvidenceIds: [],
      missingEvidence: [],
    };
  });
  return { status: 'conflict', intents, conflicts };
}

function explicitNegationConflicts(evidence: readonly ControllerEvidence[]): EvidenceConflict[] {
  const knowledge = evidence.filter((item) => item.kind === 'knowledge');
  const conflicts: EvidenceConflict[] = [];
  for (let leftIndex = 0; leftIndex < knowledge.length; leftIndex++) {
    const left = knowledge[leftIndex]!;
    for (const right of knowledge.slice(leftIndex + 1)) {
      if (left.source === right.source || !sharesIntent(left, right)) continue;
      const leftStatements = explicitNegationStatements(left.text);
      const rightStatements = explicitNegationStatements(right.text);
      const opposed = leftStatements.some((leftStatement) => rightStatements.some((rightStatement) => (
        leftStatement.key === rightStatement.key && leftStatement.negated !== rightStatement.negated
      )));
      if (!opposed) continue;
      conflicts.push({
        claim: 'Explicitly negated source statement',
        evidenceIds: [left.evidenceId, right.evidenceId],
        reason: 'Two independently sourced lines assigned to the same intent differ only by explicit negation.',
      });
    }
  }
  return conflicts;
}

function sharesIntent(left: ControllerEvidence, right: ControllerEvidence): boolean {
  const rightIds = new Set(right.intentIds);
  return left.intentIds.some((intentId) => rightIds.has(intentId));
}

function explicitNegationStatements(text: string): Array<{ key: string; negated: boolean }> {
  const auxiliaryNegation = /\b(is|are|was|were|can|could|should|must|will|does|do|has|have) not\b/gu;
  return text.split('\n').flatMap((line) => {
    const normalized = line
      .toLowerCase()
      .replace(/^[\s#>*+\-\d.)]+/gu, '')
      .replace(/[*_`~]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim();
    if (normalized.length < 24) return [];
    const negated = auxiliaryNegation.test(normalized);
    auxiliaryNegation.lastIndex = 0;
    const key = normalized.replace(auxiliaryNegation, '$1').replace(/\s+/gu, ' ').trim();
    auxiliaryNegation.lastIndex = 0;
    return [{ key, negated }];
  });
}

export function unavailableAssessment(
  plan: RetrievalPlan,
  evidence: readonly ControllerEvidence[],
): EvidenceAssessment {
  return {
    status: 'insufficient',
    intents: plan.intents.map((intent) => ({
      ...insufficientIntent(intent.intentId, 'Evidence could not be assessed reliably.'),
      evidence: evidence.filter((item) => item.intentIds.includes(intent.intentId)).map((item) => ({
        evidenceId: item.evidenceId,
        relevance: 'irrelevant',
        support: 'not_applicable',
        reason: 'Unassessed candidates are not safe to inject.',
      })),
    })),
    conflicts: [],
  };
}

function insufficientIntent(intentId: string, missing: string): IntentAssessment {
  return {
    intentId,
    evidence: [],
    sufficiency: 'insufficient',
    selectedEvidenceIds: [],
    missingEvidence: [missing],
  };
}

function dedupeIntents(intents: readonly RetrievalIntent[]): RetrievalIntent[] {
  const kept: RetrievalIntent[] = [];
  for (const intent of intents) {
    const duplicate = kept.find((item) => nearDuplicateQuery(item.query, intent.query));
    if (!duplicate) {
      kept.push({ ...intent });
      continue;
    }
    duplicate.kinds = uniqueKinds([...duplicate.kinds, ...intent.kinds]);
    duplicate.exactTerms = uniqueStrings([...duplicate.exactTerms, ...intent.exactTerms]).slice(0, MAX_EXACT_TERMS);
    duplicate.requiredEvidence = singleLine(
      `${duplicate.requiredEvidence}; ${intent.requiredEvidence}`,
      MAX_REASON_CHARS,
    );
  }
  return kept;
}

function nearDuplicateQuery(left: string, right: string): boolean {
  const a = tokenSet(left);
  const b = tokenSet(right);
  if (a.size === 0 || b.size === 0) return normalizeText(left) === normalizeText(right);
  const intersection = [...a].filter((token) => b.has(token)).length;
  const union = new Set([...a, ...b]).size;
  return intersection / union >= NEAR_DUPLICATE_QUERY_THRESHOLD;
}

function tokenSet(value: string): Set<string> {
  const normalized = normalizeText(value);
  const words = normalized.match(/[\p{L}\p{N}_.:/-]+/gu) ?? [];
  const han = normalized.match(/[\p{Script=Han}]/gu) ?? [];
  return new Set([...words, ...han]);
}

function normalizeText(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

function uniqueKinds(values: readonly ControllerKind[]): ControllerKind[] {
  return CONTROLLER_KINDS.filter((kind) => values.includes(kind));
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(stripped.slice(start, end + 1));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function arrayStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((item) => typeof item === 'string' ? [singleLine(item, MAX_QUERY_CHARS)] : []).filter(Boolean)
    : [];
}

function boundedString(value: unknown, max: number): string {
  return typeof value === 'string' ? singleLine(value, max) : '';
}

function singleLine(value: string, max: number): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}
