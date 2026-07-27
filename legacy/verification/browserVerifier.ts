import type { BrowserTargetIdentity } from '../platform/browserDriver.js';
import type { ExpectedEffectVerifierRegistry } from './registry.js';
import type {
  ActionAttempt,
  EphemeralVerificationComparator,
  ExpectedEffect,
  FreshBrowserObservation,
  GovernedOutcome,
  VerificationEvidence,
  VerificationResult,
} from './types.js';

export interface BrowserVerificationObserver {
  observeFresh(): Promise<FreshBrowserObservation>;
  relocate(expectation: ExpectedEffect, observation: FreshBrowserObservation): Promise<BrowserTargetIdentity | undefined>;
}

export interface BrowserVerifierDependencies {
  readonly observer: BrowserVerificationObserver;
  readonly registry: ExpectedEffectVerifierRegistry;
  readonly nextEvidenceId?: () => string;
}

/** Maps an exactly-once attempt to evidence and a closed governed terminal result. */
export class BrowserVerifier {
  private readonly nextEvidenceId: () => string;

  constructor(private readonly deps: BrowserVerifierDependencies) {
    this.nextEvidenceId = deps.nextEvidenceId ?? (() => `evidence-${crypto.randomUUID()}`);
  }

  async verify(attempt: ActionAttempt, expectation: ExpectedEffect | undefined, comparison: EphemeralVerificationComparator): Promise<VerificationResult> {
    if (attempt.transportStatus === 'known_failed') return this.transport(attempt, 'known_failed', 'transport_known_failed');
    if (attempt.transportStatus === 'unknown') return this.transport(attempt, 'transport_unknown', 'transport_unknown');
    if (!expectation) return this.unknown(attempt, 'expected_effect_required');

    let observation: FreshBrowserObservation;
    try { observation = await this.deps.observer.observeFresh(); }
    catch { return this.unknown(attempt, 'observation_unavailable'); }

    if (observation.controlState === 'human_intervention') return this.recovery(attempt, 'human_intervention', 'browser_human_intervention');
    if (observation.controlState === 'invalid') return this.recovery(attempt, 'control_state_invalid', 'browser_control_state_invalid');
    if (!isFresh(observation, attempt)) return this.unknown(attempt, 'evidence_not_fresh', observation);
    if (observation.browserSessionId !== attempt.browserSessionId || observation.browserGeneration !== attempt.browserGeneration) {
      return this.unknown(attempt, 'control_identity_mismatch', observation);
    }

    let target: BrowserTargetIdentity | undefined;
    try { target = await this.deps.observer.relocate(expectation, observation); }
    catch { return this.unknown(attempt, 'target_relocation_unavailable', observation); }
    if (!target || !sameTarget(target, attempt.targetIdentity)) return this.unknown(attempt, 'evidence_target_mismatch', observation, target);
    if (!this.deps.registry.has(expectation.kind)) return this.unknown(attempt, 'verifier_unavailable', observation, target);

    let evaluated;
    try { evaluated = await comparison.compare(expectation, target, observation); }
    catch { return this.unknown(attempt, 'comparison_indeterminate', observation, target); }
    const evidence = observed(attempt, observation, target, expectation, evaluated, this.nextEvidenceId());
    return evaluated.verdict === 'satisfied'
      ? { evidence, outcome: { status: 'success', actionId: attempt.actionId, evidenceId: evidence.evidenceId } }
      : evaluated.verdict === 'not_satisfied'
        ? { evidence, outcome: { status: 'failure', actionId: attempt.actionId, reason: 'external_state_not_achieved', evidenceId: evidence.evidenceId } }
        : { evidence, outcome: { status: 'unknown', actionId: attempt.actionId, reason: evaluated.reasonCode } };
  }

  private transport(attempt: ActionAttempt, verdict: 'known_failed' | 'transport_unknown', reasonCode: string): VerificationResult {
    const evidence: VerificationEvidence = { kind: 'transport', evidenceId: this.nextEvidenceId(), attemptId: attempt.attemptId, verdict, reasonCode, mayHaveChangedExternalState: attempt.mayHaveChangedExternalState };
    return verdict === 'known_failed'
      ? { evidence, outcome: { status: 'failure', actionId: attempt.actionId, reason: reasonCode, evidenceId: evidence.evidenceId } }
      : { evidence, outcome: { status: 'unknown', actionId: attempt.actionId, reason: reasonCode } };
  }

  private unknown(attempt: ActionAttempt, reasonCode: string, observation?: FreshBrowserObservation, target?: BrowserTargetIdentity): VerificationResult {
    const evidence = indeterminate(attempt, reasonCode, this.nextEvidenceId(), observation, target);
    return { evidence, outcome: { status: 'unknown', actionId: attempt.actionId, reason: reasonCode } };
  }

  private recovery(attempt: ActionAttempt, reason: 'human_intervention' | 'control_state_invalid', detail: string): VerificationResult {
    const evidence: VerificationEvidence = { kind: 'transport', evidenceId: this.nextEvidenceId(), attemptId: attempt.attemptId, verdict: 'transport_unknown', reasonCode: detail, mayHaveChangedExternalState: attempt.mayHaveChangedExternalState };
    return { evidence, outcome: { status: 'recovery_required', reason, detail } };
  }
}

function isFresh(observation: FreshBrowserObservation, attempt: ActionAttempt): boolean { return observation.sequence > attempt.sequence && observation.observedAt > attempt.attemptedAt; }
function sameTarget(relocated: BrowserTargetIdentity, attempted: BrowserTargetIdentity): boolean {
  // Agent-browser rotations replace observation IDs and opaque tokens on every
  // fresh snapshot. Stable semantic identity is the strict cross-observation
  // continuity proof; document/node identity still detects a true target drift.
  return relocated.documentGeneration === attempted.documentGeneration
    && relocated.nodeIdentity === attempted.nodeIdentity
    && relocated.semanticFingerprint === attempted.semanticFingerprint
    && relocated.pageDigest === attempted.pageDigest;
}
function digest(expectation: ExpectedEffect): string { return JSON.stringify(expectation); }
function observed(attempt: ActionAttempt, observation: FreshBrowserObservation, target: BrowserTargetIdentity, expectation: ExpectedEffect, comparison: { verdict: 'satisfied' | 'not_satisfied' | 'indeterminate'; reasonCode: string; actualEvidence?: 'same' | 'different'; actualDigest?: string }, evidenceId: string): VerificationEvidence {
  const sensitiveField = expectation.kind === 'field_value_equals' && comparison.actualEvidence !== undefined;
  return { kind: 'observed', evidenceId, attemptId: attempt.attemptId, observedSequence: observation.sequence, observedAt: observation.observedAt, browserSessionId: observation.browserSessionId, browserGeneration: observation.browserGeneration, observationId: observation.observationId, targetIdentity: target, expectedDigest: digest(expectation), ...(!sensitiveField && comparison.actualDigest !== undefined ? { actualDigest: comparison.actualDigest } : {}), verdict: comparison.verdict, reasonCode: comparison.reasonCode };
}
function indeterminate(attempt: ActionAttempt, reasonCode: string, evidenceId: string, observation?: FreshBrowserObservation, target?: BrowserTargetIdentity): VerificationEvidence {
  return { kind: 'observed', evidenceId, attemptId: attempt.attemptId, observedSequence: observation?.sequence ?? attempt.sequence, observedAt: observation?.observedAt ?? attempt.attemptedAt, browserSessionId: observation?.browserSessionId ?? attempt.browserSessionId, browserGeneration: observation?.browserGeneration ?? attempt.browserGeneration, observationId: observation?.observationId ?? attempt.targetIdentity.observationId, targetIdentity: target ?? attempt.targetIdentity, expectedDigest: '', verdict: 'indeterminate', reasonCode };
}
