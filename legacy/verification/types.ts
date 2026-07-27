import type { ExpectedEffectSpec, VerificationExpectationSpec } from '../governance/actionBinder.js';
import type { BrowserTargetIdentity } from '../platform/browserDriver.js';

export type ExpectedEffect = ExpectedEffectSpec;
export type VerificationExpectation = VerificationExpectationSpec;

export interface ActionAttempt {
  readonly attemptId: string;
  readonly actionId: string;
  readonly taskId: string;
  readonly sequence: number;
  readonly attemptedAt: string;
  readonly targetIdentity: BrowserTargetIdentity;
  readonly browserSessionId: string;
  readonly browserGeneration: number;
  readonly transportStatus: 'issued' | 'known_failed' | 'unknown';
  readonly mayHaveChangedExternalState: boolean;
}

export type VerificationEvidence =
  | {
    readonly kind: 'observed';
    readonly evidenceId: string;
    readonly attemptId: string;
    readonly observedSequence: number;
    readonly observedAt: string;
    readonly browserSessionId: string;
    readonly browserGeneration: number;
    readonly observationId: string;
    readonly targetIdentity: BrowserTargetIdentity;
    readonly expectedDigest: string;
    readonly actualDigest?: string;
    readonly verdict: 'satisfied' | 'not_satisfied' | 'indeterminate';
    readonly reasonCode: string;
  }
  | {
    readonly kind: 'transport';
    readonly evidenceId: string;
    readonly attemptId: string;
    readonly verdict: 'known_failed' | 'transport_unknown';
    readonly reasonCode: string;
    readonly mayHaveChangedExternalState: boolean;
  };

export type GovernedOutcome =
  | { readonly status: 'success'; readonly actionId: string; readonly evidenceId: string }
  | { readonly status: 'failure'; readonly actionId?: string; readonly reason: string; readonly evidenceId?: string }
  | { readonly status: 'unknown'; readonly actionId: string; readonly reason: string }
  | { readonly status: 'recovery_required'; readonly reason: 'human_intervention' | 'control_state_invalid'; readonly detail: string }
  | { readonly status: 'unresolved'; readonly semanticInputIds: readonly string[]; readonly reason: string };

/** Ephemeral only: implementations must not expose comparison inputs or values to durable records. */
export interface EphemeralVerificationComparator {
  compare(expectation: ExpectedEffect, target: BrowserTargetIdentity, observation: FreshBrowserObservation): Promise<VerificationComparison> | VerificationComparison;
  dispose?(): void;
}

export interface VerificationComparison {
  readonly verdict: 'satisfied' | 'not_satisfied' | 'indeterminate';
  readonly reasonCode: string;
  /** Non-value-derived durable marker permitted for sensitive field checks. */
  readonly actualEvidence?: 'same' | 'different';
  /** Never provide this for a field-value comparison carrying personal or secret material. */
  readonly actualDigest?: string;
}

export interface FreshBrowserObservation {
  readonly sequence: number;
  readonly observedAt: string;
  readonly browserSessionId: string;
  readonly browserGeneration: number;
  readonly observationId: string;
  readonly actualUrl: string;
  readonly targetValues?: Readonly<Record<string, string>>;
  readonly elementStates?: Readonly<Record<string, string>>;
  readonly objectStatuses?: Readonly<Record<string, string>>;
  readonly controlState?: 'valid' | 'human_intervention' | 'invalid';
}

export type VerificationResult = { readonly evidence: VerificationEvidence; readonly outcome: GovernedOutcome };
