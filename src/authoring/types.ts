import type { SkillDefinition } from '../skill/types.js';

export type CandidateState =
  | 'clarifying'
  | 'previewable'
  | 'awaiting_preview_decision'
  | 'preview_approved'
  | 'validating'
  | 'validation_failed'
  | 'validated'
  | 'awaiting_save_approval'
  | 'persisting'
  | 'persisted'
  | 'cancelled'
  | 'failed';

export type AuthoringReasonCode =
  | 'invalid_transition'
  | 'revision_conflict'
  | 'terminal_candidate'
  | 'decision_already_consumed'
  | 'candidate_invalid'
  | 'sensitive_input'
  | 'name_conflict';

export interface AuthoringCandidate {
  authoringId: string;
  candidateId: string;
  revision: number;
  state: CandidateState;
  definition?: SkillDefinition;
  /** Admitted semantic context only; never persisted, previewed, or audited verbatim. */
  context?: { goal: string; pageContext?: string };
  previewDecision?: { id: string; revision: number; status: 'approved' | 'rejected' | 'cancelled' };
  validation?: { runId: string; revision: number; status: 'succeeded' };
  /** Root cancellation also aborts the current validation attempt. Never persisted. */
  rootController?: AbortController;
  validationController?: AbortController;
  saveDecision?: { id: string; revision: number; status: 'approved' | 'rejected' | 'cancelled' };
}

export type CandidateResult =
  | { ok: true; candidate: Readonly<AuthoringCandidate> }
  | { ok: false; reason: AuthoringReasonCode };
