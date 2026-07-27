import type { BrowserSessionState } from './sessionTypes.js';

export type BrowserTaskOutcome =
  | { status: 'completed'; reason: 'completed' }
  | { status: 'cancelled'; reason: 'human_cancelled' | 'user_interrupted' }
  | { status: 'not_started'; reason: 'chrome_not_found' | 'launch_failed' | 'startup_failed' | 'connect_failed' | 'ownership_unverified' }
  | { status: 'failed'; reason: 'observation_failed' | 'session_lost' | 'recovery_failed' | 'blocking_state_persisted' | 'target_not_achieved' }
  | { status: 'unknown'; reason: 'write_outcome_unknown' };

export function browserTaskOutcomeFromState(state: BrowserSessionState): BrowserTaskOutcome | undefined {
  if (state === 'COMPLETED') return { status: 'completed', reason: 'completed' };
  if (state === 'FAILED') return { status: 'failed', reason: 'session_lost' };
  return undefined;
}
