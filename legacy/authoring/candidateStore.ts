import type { SkillDefinition } from '../skill/types.js';
import type { AuthoringCandidate, CandidateResult, CandidateState } from './types.js';

const terminalStates = new Set<CandidateState>(['persisted', 'cancelled', 'failed']);

export class AuthoringCandidateStore {
  private readonly candidates = new Map<string, AuthoringCandidate>();
  private nextId = 0;

  create(authoringId: string, context?: { goal: string; pageContext?: string }): Readonly<AuthoringCandidate> {
    const candidate: AuthoringCandidate = {
      authoringId,
      candidateId: `candidate-${++this.nextId}`,
      revision: 0,
      state: 'clarifying',
      ...(context ? { context } : {}),
      rootController: new AbortController(),
    };
    this.candidates.set(candidate.candidateId, candidate);
    return this.snapshot(candidate);
  }

  get(candidateId: string): Readonly<AuthoringCandidate> | undefined {
    const candidate = this.candidates.get(candidateId);
    return candidate && this.snapshot(candidate);
  }

  getByAuthoringId(authoringId: string): Readonly<AuthoringCandidate> | undefined {
    for (const candidate of this.candidates.values()) {
      if (candidate.authoringId === authoringId && !terminalStates.has(candidate.state)) return this.snapshot(candidate);
    }
    return undefined;
  }

  publishRevision(candidateId: string, expectedRevision: number, definition: SkillDefinition): CandidateResult {
    const candidate = this.current(candidateId, expectedRevision);
    if (!candidate.ok) return candidate;
    if (terminalStates.has(candidate.candidate.state)) return { ok: false, reason: 'terminal_candidate' };
    candidate.candidate.validationController?.abort();
    candidate.candidate.validationController = undefined;
    candidate.candidate.revision++;
    candidate.candidate.definition = definition;
    candidate.candidate.previewDecision = undefined;
    candidate.candidate.validation = undefined;
    candidate.candidate.saveDecision = undefined;
    candidate.candidate.state = 'awaiting_preview_decision';
    return { ok: true, candidate: this.snapshot(candidate.candidate) };
  }

  decidePreview(candidateId: string, expectedRevision: number, decision: 'approve' | 'reject' | 'cancel', decisionId: string): CandidateResult {
    const candidate = this.current(candidateId, expectedRevision);
    if (!candidate.ok) return candidate;
    if (candidate.candidate.state !== 'awaiting_preview_decision') return { ok: false, reason: 'invalid_transition' };
    if (decision === 'cancel') {
      candidate.candidate.previewDecision = { id: decisionId, revision: expectedRevision, status: 'cancelled' };
      return this.transition(candidate.candidate, 'cancelled');
    }
    if (decision === 'reject') {
      candidate.candidate.previewDecision = { id: decisionId, revision: expectedRevision, status: 'rejected' };
      return this.transition(candidate.candidate, 'previewable');
    }
    candidate.candidate.previewDecision = { id: decisionId, revision: expectedRevision, status: 'approved' };
    return this.transition(candidate.candidate, 'preview_approved');
  }

  beginValidation(candidateId: string, expectedRevision: number): CandidateResult {
    const candidate = this.current(candidateId, expectedRevision);
    if (!candidate.ok) return candidate;
    if (candidate.candidate.state !== 'preview_approved' || candidate.candidate.previewDecision?.revision !== expectedRevision) {
      return { ok: false, reason: 'invalid_transition' };
    }
    candidate.candidate.validationController?.abort();
    candidate.candidate.validationController = new AbortController();
    if (candidate.candidate.rootController?.signal.aborted) candidate.candidate.validationController.abort();
    return this.transition(candidate.candidate, 'validating');
  }

  validationSignal(candidateId: string, expectedRevision: number): AbortSignal | undefined {
    const candidate = this.current(candidateId, expectedRevision);
    return candidate.ok ? candidate.candidate.validationController?.signal : undefined;
  }

  markValidationFailed(candidateId: string, expectedRevision: number): CandidateResult {
    const candidate = this.current(candidateId, expectedRevision);
    if (!candidate.ok) return candidate;
    if (candidate.candidate.state !== 'validating') return { ok: false, reason: 'invalid_transition' };
    return this.transition(candidate.candidate, 'validation_failed');
  }

  markValidated(candidateId: string, expectedRevision: number, runId: string): CandidateResult {
    const candidate = this.current(candidateId, expectedRevision);
    if (!candidate.ok) return candidate;
    if (candidate.candidate.state !== 'validating' || candidate.candidate.previewDecision?.revision !== expectedRevision) {
      return { ok: false, reason: 'invalid_transition' };
    }
    candidate.candidate.validation = { runId, revision: expectedRevision, status: 'succeeded' };
    return this.transition(candidate.candidate, 'awaiting_save_approval');
  }

  decideSave(candidateId: string, expectedRevision: number, decision: 'approve' | 'reject' | 'cancel', decisionId: string): CandidateResult {
    const candidate = this.current(candidateId, expectedRevision);
    if (!candidate.ok) return candidate;
    if (candidate.candidate.state !== 'awaiting_save_approval' || candidate.candidate.validation?.revision !== expectedRevision) return { ok: false, reason: 'invalid_transition' };
    candidate.candidate.saveDecision = { id: decisionId, revision: expectedRevision, status: decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'cancelled' };
    if (decision === 'approve') return this.transition(candidate.candidate, 'persisting');
    return this.transition(candidate.candidate, decision === 'cancel' ? 'cancelled' : 'failed');
  }

  /** Renaming after a conflict invalidates validation and requires a new preview. */
  renameForConflict(candidateId: string, expectedRevision: number, definition: SkillDefinition): CandidateResult {
    const candidate = this.current(candidateId, expectedRevision);
    if (!candidate.ok) return candidate;
    if (candidate.candidate.state !== 'awaiting_save_approval') return { ok: false, reason: 'invalid_transition' };
    candidate.candidate.revision++;
    candidate.candidate.definition = definition;
    candidate.candidate.previewDecision = undefined;
    candidate.candidate.validation = undefined;
    candidate.candidate.saveDecision = undefined;
    return this.transition(candidate.candidate, 'awaiting_preview_decision');
  }

  /** Returns a candidate to explicit save approval after a CAS-safe name conflict. */
  awaitSaveResolution(candidateId: string, expectedRevision: number): CandidateResult {
    const candidate = this.current(candidateId, expectedRevision);
    if (!candidate.ok) return candidate;
    if (candidate.candidate.state !== 'persisting') return { ok: false, reason: 'invalid_transition' };
    return this.transition(candidate.candidate, 'awaiting_save_approval');
  }

  markPersisted(candidateId: string, expectedRevision: number): CandidateResult {
    const candidate = this.current(candidateId, expectedRevision);
    if (!candidate.ok) return candidate;
    if (candidate.candidate.state !== 'persisting') return { ok: false, reason: 'invalid_transition' };
    return this.transition(candidate.candidate, 'persisted');
  }

  markFailed(candidateId: string, expectedRevision: number): CandidateResult {
    const candidate = this.current(candidateId, expectedRevision);
    if (!candidate.ok) return candidate;
    if (terminalStates.has(candidate.candidate.state)) return { ok: false, reason: 'terminal_candidate' };
    return this.transition(candidate.candidate, 'failed');
  }

  cancel(candidateId: string, expectedRevision: number): CandidateResult {
    const candidate = this.current(candidateId, expectedRevision);
    if (!candidate.ok) return candidate;
    if (terminalStates.has(candidate.candidate.state)) return { ok: false, reason: 'terminal_candidate' };
    candidate.candidate.rootController?.abort();
    candidate.candidate.validationController?.abort();
    return this.transition(candidate.candidate, 'cancelled');
  }

  /** Cancels all non-terminal candidates when their owning session is discarded. */
  cancelAll(): void {
    for (const candidate of this.candidates.values()) {
      if (!terminalStates.has(candidate.state)) {
        candidate.state = 'cancelled';
        candidate.rootController?.abort();
        candidate.validationController?.abort();
      }
    }
    this.candidates.clear();
  }

  private current(candidateId: string, expectedRevision: number): { ok: true; candidate: AuthoringCandidate } | { ok: false; reason: 'revision_conflict' } {
    const candidate = this.candidates.get(candidateId);
    if (!candidate || candidate.revision !== expectedRevision) return { ok: false, reason: 'revision_conflict' };
    return { ok: true, candidate };
  }

  private transition(candidate: AuthoringCandidate, state: CandidateState): CandidateResult {
    candidate.state = state;
    return { ok: true, candidate: this.snapshot(candidate) };
  }

  private snapshot(candidate: AuthoringCandidate): Readonly<AuthoringCandidate> {
    return Object.freeze({ ...candidate });
  }
}
