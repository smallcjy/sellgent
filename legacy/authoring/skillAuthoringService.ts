import { createHash, randomUUID } from 'node:crypto';
import type { OperationLog } from '../logging/operationLog.js';
import type { SkillRepository } from '../skill/repository.js';
import { validateSkillDefinition } from '../skill/schema.js';
import type { SkillDefinition, SkillResult } from '../skill/types.js';
import type { TraceEmitter } from '../trace/emitter.js';
import type { SkillCandidateGenerator, CandidateGeneration } from './candidateGenerator.js';
import type { EphemeralRuntimeInputChannel } from './ephemeralRuntimeInputChannel.js';
import { AuthoringCandidateStore } from './candidateStore.js';
import { SensitiveInputGuard } from './sensitiveInputGuard.js';
import type { AuthoringCandidate, CandidateResult } from './types.js';

export type PreviewDecision = 'approve' | 'reject' | 'cancel';
export type SaveDecision = 'approve' | 'reject' | 'cancel';
export type SaveConflictDecision = 'replace' | 'rename' | 'cancel';
export type SaveConflict = { name: string; contentHash: string };
export type SaveRepository = Pick<SkillRepository, 'save'>;
export type SkillAuthoringRepository = SaveRepository & {
  inspect: (name: string) => Promise<SaveConflict | undefined>;
};
export type AuthoringOutcome =
  | { status: 'candidate_ready'; candidate: Readonly<AuthoringCandidate>; preview: string }
  | { status: 'clarifying'; message: string }
  | { status: 'validating'; candidate: Readonly<AuthoringCandidate> }
  | { status: 'awaiting_save_approval'; candidate: Readonly<AuthoringCandidate>; preview: string }
  | { status: 'save_conflict'; candidate: Readonly<AuthoringCandidate>; conflict: SaveConflict }
  | { status: 'saved'; name: string }
  | { status: 'not_saved'; reason: 'cancelled' | 'rejected' | 'validation_failed' }
  | { status: 'failed'; phase: 'input' | 'generation' | 'validation' | 'persistence'; reason: string };

export interface SkillAuthoringServiceDeps {
  generator: SkillCandidateGenerator;
  validator?: (raw: unknown) => SkillDefinition;
  store?: AuthoringCandidateStore;
  guard?: SensitiveInputGuard;
  validateDefinition: (definition: SkillDefinition, signal?: AbortSignal, context?: { candidateId: string; revision: number }) => Promise<SkillResult>;
  repository: SkillAuthoringRepository;
  log?: Pick<OperationLog, 'append'>;
  trace?: Pick<TraceEmitter, 'emit'>;
  runtimeInputChannel?: EphemeralRuntimeInputChannel;
}

/** Session-scoped lifecycle. It deliberately does not register tools or interact with the CLI. */
export class SkillAuthoringService {
  readonly store: AuthoringCandidateStore;
  private readonly validator: (raw: unknown) => SkillDefinition;
  private readonly guard: SensitiveInputGuard;

  constructor(private readonly deps: SkillAuthoringServiceDeps) {
    this.store = deps.store ?? new AuthoringCandidateStore();
    this.validator = deps.validator ?? validateSkillDefinition;
    this.guard = deps.guard ?? new SensitiveInputGuard();
  }

  async start(authoringId: string, input: { goal: string; pageContext?: string }, signal?: AbortSignal): Promise<AuthoringOutcome> {
    const admitted = this.admit(input.goal);
    if (!admitted.ok) return admitted.outcome;
    const pageContext = input.pageContext === undefined ? undefined : this.admit(input.pageContext);
    if (pageContext && !pageContext.ok) return pageContext.outcome;
    const existing = this.store.getByAuthoringId(authoringId);
    if (existing) return { status: 'failed', phase: 'generation', reason: 'authoring_already_active' };
    const candidate = this.store.create(authoringId, { goal: admitted.value, ...(pageContext ? { pageContext: pageContext.value } : {}) });
    if (!(await this.audit(candidate, 'started')) || !(await this.audit(candidate, 'goal_summary_recorded', { safeSummary: { goalDigest: digest(admitted.value), safeGoalSummary: summarizeGoal(admitted.value) } }))) {
      return this.auditFailure('generation');
    }
    return this.generate(candidate, { goal: admitted.value, pageContext: pageContext?.value }, signal);
  }

  async clarify(authoringId: string, answer: string, signal?: AbortSignal): Promise<AuthoringOutcome> {
    const admitted = this.admit(answer);
    if (!admitted.ok) return admitted.outcome;
    const candidate = this.store.getByAuthoringId(authoringId);
    if (!candidate?.context || candidate.state !== 'clarifying') {
      return { status: 'failed', phase: 'generation', reason: 'clarification_unavailable' };
    }
    return this.generate(candidate, { ...candidate.context, correction: admitted.value }, signal);
  }

  async revise(candidateId: string, revision: number, correction: string, signal?: AbortSignal): Promise<AuthoringOutcome> {
    const admitted = this.admit(correction);
    if (!admitted.ok) return admitted.outcome;
    const current = this.store.get(candidateId);
    if (!current?.context) return { status: 'failed', phase: 'generation', reason: 'Candidate is unavailable.' };
    return this.generate(current, { ...current.context, correction: admitted.value }, signal, revision);
  }

  private async generate(candidate: Readonly<AuthoringCandidate>, input: { goal: string; pageContext?: string; correction?: string }, signal?: AbortSignal, revision?: number): Promise<AuthoringOutcome> {
    try {
      const raw = await this.deps.generator.generate(input, signal);
      if (isClarification(raw)) {
        await this.audit(candidate, 'clarification_requested');
        return { status: 'clarifying', message: raw.question };
      }
      const definition = this.validator(unwrapCandidate(raw));
      const published = this.store.publishRevision(candidate.candidateId, revision ?? candidate.revision, definition);
      if (!published.ok) return this.storeFailure('generation', published);
      if (!(await this.audit(published.candidate, 'preview_presented'))) return this.auditFailure('generation');
      return { status: 'candidate_ready', candidate: published.candidate, preview: renderPreview(definition) };
    } catch (error) {
      return { status: 'failed', phase: 'generation', reason: safeError(error) };
    }
  }

  async decidePreview(candidateId: string, revision: number, decision: PreviewDecision): Promise<AuthoringOutcome> {
    const result = this.store.decidePreview(candidateId, revision, decision, randomUUID());
    if (!result.ok) return this.storeFailure('validation', result);
    const event = decision === 'approve' ? 'preview_approved' : decision === 'reject' ? 'preview_rejected' : 'preview_cancelled';
    if (!(await this.audit(result.candidate, event))) return this.auditFailure('validation');
    if (decision === 'cancel') return { status: 'not_saved', reason: 'cancelled' };
    if (decision === 'reject') return { status: 'not_saved', reason: 'rejected' };
    return { status: 'validating', candidate: result.candidate };
  }

  async validate(candidateId: string, revision: number, signal?: AbortSignal): Promise<AuthoringOutcome> {
    const begun = this.store.beginValidation(candidateId, revision);
    if (!begun.ok) return this.storeFailure('validation', begun);
    if (!(await this.audit(begun.candidate, 'validation_started'))) return this.auditFailure('validation');
    const validationSignal = anySignal(signal, this.store.validationSignal(candidateId, revision));
    try {
      const result = await this.deps.validateDefinition(begun.candidate.definition!, validationSignal, { candidateId, revision });
      if (result.authoring?.status === 'candidate_ready') {
        const revised = this.store.get(result.authoring.candidateId ?? '');
        if (revised?.definition && revised.revision === result.authoring.revision && revised.state === 'awaiting_preview_decision') {
          return { status: 'candidate_ready', candidate: revised, preview: result.authoring.preview ?? renderPreview(revised.definition) };
        }
        return { status: 'failed', phase: 'validation', reason: 'revised_candidate_unavailable' };
      }
      if (result.authoring?.status === 'clarifying') return { status: 'clarifying', message: result.authoring.message ?? 'Please clarify the revised target.' };
      const current = this.store.get(candidateId);
      if (!current || current.revision !== revision || current.state !== 'validating' || validationSignal?.aborted) {
        return { status: 'not_saved', reason: 'cancelled' };
      }
      if (!result.success) {
        const failed = this.store.markValidationFailed(candidateId, revision);
        if (!failed.ok) return this.storeFailure('validation', failed);
        if (!(await this.audit(failed.candidate, 'validation_failed'))) return this.auditFailure('validation');
        return { status: 'not_saved', reason: 'validation_failed' };
      }
      const completed = this.store.markValidated(candidateId, revision, randomUUID());
      if (!completed.ok) return this.storeFailure('validation', completed);
      if (!(await this.audit(completed.candidate, 'validation_succeeded'))) return this.auditFailure('validation');
      return { status: 'awaiting_save_approval', candidate: completed.candidate, preview: renderPreview(completed.candidate.definition!) };
    } catch (error) {
      const current = this.store.get(candidateId);
      if (validationSignal?.aborted || !current || current.revision !== revision || current.state !== 'validating') {
        return { status: 'not_saved', reason: 'cancelled' };
      }
      const failed = this.store.markValidationFailed(candidateId, revision);
      if (failed.ok && !(await this.audit(failed.candidate, 'validation_failed'))) return this.auditFailure('validation');
      return { status: 'failed', phase: 'validation', reason: safeError(error) };
    }
  }

  async decideSave(candidateId: string, revision: number, decision: SaveDecision): Promise<AuthoringOutcome> {
    const candidate = this.store.get(candidateId);
    if (!candidate?.definition || candidate.revision !== revision || candidate.state !== 'awaiting_save_approval') {
      return { status: 'failed', phase: 'persistence', reason: 'revision_conflict' };
    }
    if (decision === 'cancel' || decision === 'reject') {
      const claimed = this.store.decideSave(candidateId, revision, decision, randomUUID());
      if (!claimed.ok) return this.storeFailure('persistence', claimed);
      if (!(await this.audit(claimed.candidate, decision === 'cancel' ? 'save_cancelled' : 'save_rejected'))) return this.auditFailure('persistence');
      return { status: 'not_saved', reason: decision === 'cancel' ? 'cancelled' : 'rejected' };
    }

    const conflict = await this.inspectConflict(candidate.definition.name);
    if (conflict) return { status: 'save_conflict', candidate, conflict };
    return this.persist(candidateId, revision);
  }

  async resolveSaveConflict(candidateId: string, revision: number, decision: SaveConflictDecision, name?: string): Promise<AuthoringOutcome> {
    const candidate = this.store.get(candidateId);
    if (!candidate?.definition || candidate.revision !== revision || candidate.state !== 'awaiting_save_approval') {
      return { status: 'failed', phase: 'persistence', reason: 'revision_conflict' };
    }
    if (decision === 'cancel') {
      const cancelled = this.store.decideSave(candidateId, revision, 'cancel', randomUUID());
      if (!cancelled.ok) return this.storeFailure('persistence', cancelled);
      if (!(await this.audit(cancelled.candidate, 'save_cancelled'))) return this.auditFailure('persistence');
      return { status: 'not_saved', reason: 'cancelled' };
    }
    if (decision === 'rename') {
      if (!name) return { status: 'failed', phase: 'persistence', reason: 'A new Skill name is required.' };
      try {
        const definition = this.validator({ ...candidate.definition, name });
        const renamed = this.store.renameForConflict(candidateId, revision, definition);
        if (!renamed.ok) return this.storeFailure('persistence', renamed);
        await this.audit(renamed.candidate, 'preview_presented');
        return { status: 'candidate_ready', candidate: renamed.candidate, preview: renderPreview(definition) };
      } catch (error) {
        return { status: 'failed', phase: 'persistence', reason: safeError(error) };
      }
    }
    const current = await this.inspectConflict(candidate.definition.name);
    if (!current) return { status: 'failed', phase: 'persistence', reason: 'name_conflict_changed' };
    return this.persist(candidateId, revision, current.contentHash);
  }

  private async persist(candidateId: string, revision: number, expectedContentHash?: string): Promise<AuthoringOutcome> {
    const claimed = this.store.decideSave(candidateId, revision, 'approve', randomUUID());
    if (!claimed.ok) return this.storeFailure('persistence', claimed);
    if (!(await this.audit(claimed.candidate, 'save_approved'))) return this.auditFailure('persistence');
    try {
      const saved = await this.deps.repository.save(claimed.candidate.definition!, expectedContentHash === undefined ? {} : { expectedContentHash });
      const persisted = this.store.markPersisted(candidateId, revision);
      if (!persisted.ok) return this.storeFailure('persistence', persisted);
      if (!(await this.audit(persisted.candidate, 'persisted'))) return this.auditFailure('persistence');
      return { status: 'saved', name: saved.name };
    } catch (error) {
      const message = safeError(error);
      if (message === 'Skill name conflict') {
        const restored = this.store.awaitSaveResolution(candidateId, revision);
        const candidate = this.store.get(candidateId);
        if (!restored.ok || !candidate?.definition) return this.storeFailure('persistence', restored);
        const conflict = await this.inspectConflict(candidate.definition.name);
        if (conflict) return { status: 'save_conflict', candidate, conflict };
      }
      this.store.markFailed(candidateId, revision);
      const terminal = this.store.get(candidateId);
      if (terminal && !(await this.audit(terminal, 'persist_failed', { reason: message }))) return this.auditFailure('persistence');
      return { status: 'failed', phase: 'persistence', reason: message };
    }
  }

  private async inspectConflict(name: string): Promise<SaveConflict | undefined> {
    try { return await this.deps.repository.inspect(name); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  cancel(candidateId: string, revision: number): AuthoringOutcome {
    const cancelled = this.store.cancel(candidateId, revision);
    if (!cancelled.ok) return this.storeFailure('validation', cancelled);
    this.deps.runtimeInputChannel?.disposeAll();
    void this.audit(cancelled.candidate, 'cancelled');
    return { status: 'not_saved', reason: 'cancelled' };
  }

  /** Drops every in-memory candidate when its CLI session ends or is switched. */
  cancelAndDispose(): void {
    this.store.cancelAll();
    this.deps.runtimeInputChannel?.disposeAll();
  }

  private admit(raw: string): { ok: true; value: string } | { ok: false; outcome: AuthoringOutcome } {
    const assessment = this.guard.assess(raw);
    if (assessment.kind === 'safe') return { ok: true, value: raw };
    return { ok: false, outcome: { status: 'failed', phase: 'input', reason: assessment.message } };
  }

  private async audit(candidate: Readonly<AuthoringCandidate>, event: import('../logging/operationLog.js').SkillAuthoringEventName, extra: Partial<import('../logging/operationLog.js').SkillAuthoringLogEntry> = {}): Promise<boolean> {
    const entry = {
      recordType: 'skill_authoring' as const, timestamp: new Date().toISOString(), eventId: randomUUID(),
      authoringId: candidate.authoringId, candidateId: candidate.candidateId, candidateRevision: candidate.revision,
      ...(candidate.validation ? { validationRunId: candidate.validation.runId } : {}),
      ...(candidate.saveDecision ? { saveDecisionId: candidate.saveDecision.id } : {}),
      actor: 'system' as const, event, ...extra,
    };
    try { await this.deps.log?.append(entry); } catch { return false; }
    try { this.deps.trace?.emit({ type: 'skill_authoring', authoringId: candidate.authoringId, event, candidateRevision: candidate.revision, ...(candidate.validation ? { validationRunId: candidate.validation.runId } : {}), ...(candidate.saveDecision ? { saveDecisionId: candidate.saveDecision.id } : {}) }); } catch { /* trace is best-effort */ }
    return true;
  }

  private auditFailure(phase: 'generation' | 'validation' | 'persistence'): AuthoringOutcome {
    return { status: 'failed', phase, reason: 'audit_append_failed' };
  }

  private storeFailure(phase: 'generation' | 'validation' | 'persistence', result: CandidateResult): AuthoringOutcome {
    return { status: 'failed', phase, reason: result.ok ? 'Unexpected authoring state.' : result.reason };
  }
}

function renderPreview(definition: SkillDefinition): string {
  return `Name: ${definition.name}\nGoal: ${definition.goal}\nPage: ${definition.page_hints.url_pattern}\nConstraints: ${Object.keys(definition.constraints).join(', ') || 'None'}`;
}
function safeError(error: unknown): string { return error instanceof Error ? error.message.replace(/(?:Bearer\s+)?[A-Za-z0-9._~+/=-]{16,}/g, '<REDACTED>') : 'Authoring failed.'; }
function isClarification(value: unknown): value is Extract<CandidateGeneration, { kind: 'needs_clarification' }> {
  return !!value && typeof value === 'object' && (value as { kind?: unknown }).kind === 'needs_clarification'
    && typeof (value as { question?: unknown }).question === 'string';
}
function unwrapCandidate(value: unknown | CandidateGeneration): unknown {
  return !!value && typeof value === 'object' && (value as { kind?: unknown }).kind === 'candidate'
    ? (value as Extract<CandidateGeneration, { kind: 'candidate' }>).raw
    : value;
}
function anySignal(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => !!signal);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  const controller = new AbortController();
  for (const signal of active) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller.signal;
}
function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function summarizeGoal(_value: string): { objective: string; pageScope?: string; constraintLabels: string[] } {
  return { objective: 'User requested a Skill', constraintLabels: [] };
}
