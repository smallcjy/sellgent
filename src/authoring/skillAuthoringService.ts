import { randomUUID } from 'node:crypto';
import type { OperationLog } from '../logging/operationLog.js';
import type { SkillRepository } from '../skill/repository.js';
import { validateSkillDefinition } from '../skill/schema.js';
import type { SkillDefinition, SkillResult } from '../skill/types.js';
import type { TraceEmitter } from '../trace/emitter.js';
import type { SkillCandidateGenerator } from './candidateGenerator.js';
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
  validateDefinition: (definition: SkillDefinition, signal?: AbortSignal) => Promise<SkillResult>;
  repository: SkillAuthoringRepository;
  log?: Pick<OperationLog, 'append'>;
  trace?: Pick<TraceEmitter, 'emit'>;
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
    const candidate = this.store.create(authoringId);
    await this.audit(candidate, 'started');
    try {
      const raw = await this.deps.generator.generate({ goal: admitted.value, pageContext: input.pageContext }, signal);
      const definition = this.validator(raw);
      const published = this.store.publishRevision(candidate.candidateId, 0, definition);
      if (!published.ok) return this.storeFailure('generation', published);
      await this.audit(published.candidate, 'preview_presented');
      return { status: 'candidate_ready', candidate: published.candidate, preview: renderPreview(definition) };
    } catch (error) {
      return { status: 'failed', phase: 'generation', reason: safeError(error) };
    }
  }

  async revise(candidateId: string, revision: number, correction: string, signal?: AbortSignal): Promise<AuthoringOutcome> {
    const admitted = this.admit(correction);
    if (!admitted.ok) return admitted.outcome;
    const current = this.store.get(candidateId);
    if (!current?.definition) return { status: 'failed', phase: 'generation', reason: 'Candidate is unavailable.' };
    try {
      const raw = await this.deps.generator.generate({ goal: current.definition.goal, correction: admitted.value }, signal);
      const definition = this.validator(raw);
      const published = this.store.publishRevision(candidateId, revision, definition);
      if (!published.ok) return this.storeFailure('generation', published);
      await this.audit(published.candidate, 'preview_presented');
      return { status: 'candidate_ready', candidate: published.candidate, preview: renderPreview(definition) };
    } catch (error) {
      return { status: 'failed', phase: 'generation', reason: safeError(error) };
    }
  }

  async decidePreview(candidateId: string, revision: number, decision: PreviewDecision): Promise<AuthoringOutcome> {
    const result = this.store.decidePreview(candidateId, revision, decision, randomUUID());
    if (!result.ok) return this.storeFailure('validation', result);
    await this.audit(result.candidate, decision === 'approve' ? 'preview_approved' : decision === 'reject' ? 'preview_rejected' : 'cancelled');
    if (decision === 'cancel') return { status: 'not_saved', reason: 'cancelled' };
    if (decision === 'reject') return { status: 'not_saved', reason: 'rejected' };
    return { status: 'validating', candidate: result.candidate };
  }

  async validate(candidateId: string, revision: number, signal?: AbortSignal): Promise<AuthoringOutcome> {
    const begun = this.store.beginValidation(candidateId, revision);
    if (!begun.ok) return this.storeFailure('validation', begun);
    await this.audit(begun.candidate, 'validation_started');
    try {
      const result = await this.deps.validateDefinition(begun.candidate.definition!, signal);
      if (!result.success) {
        const failed = this.store.markValidationFailed(candidateId, revision);
        if (!failed.ok) return this.storeFailure('validation', failed);
        await this.audit(failed.candidate, 'validation_failed');
        return { status: 'not_saved', reason: 'validation_failed' };
      }
      const completed = this.store.markValidated(candidateId, revision, randomUUID());
      if (!completed.ok) return this.storeFailure('validation', completed);
      await this.audit(completed.candidate, 'validation_succeeded');
      return { status: 'awaiting_save_approval', candidate: completed.candidate, preview: renderPreview(completed.candidate.definition!) };
    } catch (error) {
      const failed = this.store.markValidationFailed(candidateId, revision);
      if (failed.ok) await this.audit(failed.candidate, 'validation_failed');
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
    try {
      const saved = await this.deps.repository.save(claimed.candidate.definition!, expectedContentHash === undefined ? {} : { expectedContentHash });
      const persisted = this.store.markPersisted(candidateId, revision);
      if (!persisted.ok) return this.storeFailure('persistence', persisted);
      await this.audit(persisted.candidate, 'persisted');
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
      return { status: 'failed', phase: 'persistence', reason: message };
    }
  }

  private async inspectConflict(name: string): Promise<SaveConflict | undefined> {
    try { return await this.deps.repository.inspect(name); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  /** Drops every in-memory candidate when its CLI session ends or is switched. */
  cancelAndDispose(): void {
    this.store.cancelAll();
  }

  private admit(raw: string): { ok: true; value: string } | { ok: false; outcome: AuthoringOutcome } {
    const assessment = this.guard.assess(raw);
    if (assessment.kind === 'safe') return { ok: true, value: raw };
    return { ok: false, outcome: { status: 'failed', phase: 'input', reason: assessment.message } };
  }

  private async audit(candidate: Readonly<AuthoringCandidate>, event: import('../logging/operationLog.js').SkillAuthoringEventName): Promise<void> {
    const entry = { recordType: 'skill_authoring' as const, timestamp: new Date().toISOString(), eventId: randomUUID(), authoringId: candidate.authoringId, candidateId: candidate.candidateId, candidateRevision: candidate.revision, event };
    try { await this.deps.log?.append(entry); } catch { /* audit is not a control path */ }
    try { this.deps.trace?.emit({ type: 'skill_authoring', authoringId: candidate.authoringId, event }); } catch { /* trace is not a control path */ }
  }

  private storeFailure(phase: 'generation' | 'validation' | 'persistence', result: CandidateResult): AuthoringOutcome {
    return { status: 'failed', phase, reason: result.ok ? 'Unexpected authoring state.' : result.reason };
  }
}

function renderPreview(definition: SkillDefinition): string {
  return `Name: ${definition.name}\nGoal: ${definition.goal}\nPage: ${definition.page_hints.url_pattern}\nConstraints: ${Object.keys(definition.constraints).join(', ') || 'None'}`;
}
function safeError(error: unknown): string { return error instanceof Error ? error.message.replace(/(?:Bearer\s+)?[A-Za-z0-9._~+/=-]{16,}/g, '<REDACTED>') : 'Authoring failed.'; }
