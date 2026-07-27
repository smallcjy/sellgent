export type BrowserSessionState =
  | 'STARTING'
  | 'READY'
  | 'AGENT_ACTIVE'
  | 'WAITING_FOR_HUMAN'
  | 'RESUMING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CLOSED';

export type BrowserCommandPurpose =
  | 'agent_action'
  | 'resume_observation'
  | 'disconnect';

export interface BrowserCommandPermit {
  sessionId: string;
  generation: number;
  purpose: BrowserCommandPurpose;
}

export interface BrowserPermitContext {
  sessionId: string;
  generation: number;
  state: BrowserSessionState;
}

export type BrowserPermitValidation =
  | { ok: true }
  | { ok: false; reason: 'session_mismatch' | 'stale_generation' | 'state_disallowed' };

const allowedPurposes: Readonly<Record<BrowserSessionState, readonly BrowserCommandPurpose[]>> = {
  STARTING: ['disconnect'],
  READY: ['agent_action', 'disconnect'],
  AGENT_ACTIVE: ['agent_action', 'disconnect'],
  WAITING_FOR_HUMAN: ['disconnect'],
  RESUMING: ['resume_observation', 'disconnect'],
  COMPLETED: ['disconnect'],
  FAILED: ['disconnect'],
  CLOSED: ['disconnect'],
};

/** Validate a command permit immediately before command execution. */
export function validateBrowserCommandPermit(
  permit: BrowserCommandPermit,
  context: BrowserPermitContext,
): BrowserPermitValidation {
  if (permit.sessionId !== context.sessionId) {
    return { ok: false, reason: 'session_mismatch' };
  }

  if (permit.generation !== context.generation) {
    return { ok: false, reason: 'stale_generation' };
  }

  if (!allowedPurposes[context.state].includes(permit.purpose)) {
    return { ok: false, reason: 'state_disallowed' };
  }

  return { ok: true };
}
