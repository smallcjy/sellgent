import {
  assessBlocking,
  type BlockingAssessment,
  type BlockingReason,
  type UncertainBlockingReason,
} from './blockingStateDetector.js';
import { BrowserSessionManager } from './browserSessionManager.js';
import type { PageObservation } from '../platform/browserDriver.js';

export type HumanControlDecision = 'resume' | 'cancel';
export type HumanInterventionReason = BlockingReason | UncertainBlockingReason;

export type HumanControlEvent =
  | { type: 'waiting_for_human'; generation: number; reason: HumanInterventionReason; instruction: string; runId?: string }
  | { type: 'waiting_again'; generation: number; reason: HumanInterventionReason; instruction: string; runId?: string }
  | { type: 'resume_requested'; generation: number; runId?: string }
  | { type: 'resuming'; generation: number; runId?: string }
  | { type: 'replan_required'; generation: number; page?: PageObservation; runId?: string }
  | { type: 'cancelled'; generation: number; runId?: string }
  | { type: 'session_lost'; generation: number; runId?: string };

export interface HumanControlDecisionSource {
  waitForDecision(signal?: AbortSignal): Promise<HumanControlDecision>;
}

export interface BrowserControlCoordinatorDependencies {
  decisionSource: HumanControlDecisionSource;
  onEvent?: (event: HumanControlEvent) => void;
  audit?: (event: HumanControlEvent) => void;
  onState?: (state: import('./sessionTypes.js').BrowserSessionState, message: string) => void;
  trace?: { emit(input: import('../trace/types.js').TraceEventInput): void };
  runId?: string;
}

export type BrowserControlResult =
  | { status: 'replan_required'; observation: PageObservation }
  | { status: 'cancelled' }
  | { status: 'session_lost' };

/** Builds safe CLI-facing text without coupling this coordinator to a CLI. */
export function buildHumanInterventionInstruction(): string {
  return 'Complete the required browser step, then choose resume to reassess the page or cancel to stop this session.';
}

/** Coordinates a blocked session and never replays the original action. */
export class BrowserControlCoordinator {
  constructor(
    private readonly session: BrowserSessionManager,
    private readonly dependencies: BrowserControlCoordinatorDependencies,
  ) {}

  async coordinate(initial: BlockingAssessment, signal?: AbortSignal, runId = this.dependencies.runId ?? 'browser-task'): Promise<BrowserControlResult> {
    let assessment = initial;

    while (assessment.kind !== 'clear') {
      const generation = await this.session.enterHumanWait(assessment.reason);
      this.publish({
        type: 'waiting_for_human', generation, reason: assessment.reason,
        instruction: buildHumanInterventionInstruction(),
      }, runId);
      this.dependencies.onState?.('WAITING_FOR_HUMAN', `Browser session is waiting for you: ${assessment.reason}. Complete the required step in the visible Chrome window.`);

      if (await this.awaitDecision(signal) !== 'resume') {
        this.session.fail();
        this.publish({ type: 'cancelled', generation: this.session.getGeneration() }, runId);
        return { status: 'cancelled' };
      }

      try {
        // Resumption begins a new observation/replan cycle. The coordinator never
        // retains an action permit, target review, decision revision, or confirmation.
        throwIfAborted(signal);
        this.publish({ type: 'resume_requested', generation: this.session.getGeneration() }, runId);
        this.session.beginResume();
        this.publish({ type: 'resuming', generation: this.session.getGeneration() }, runId);
        const permit = this.session.issueResumeObservationPermit();
        const observation = await this.session.observe(permit, signal);
        throwIfAborted(signal);
        assessment = assessBlocking(observation);
        if (assessment.kind === 'clear') {
          this.session.activateAgent();
          this.publish({ type: 'replan_required', generation: this.session.getGeneration(), page: observation }, runId);
          return { status: 'replan_required', observation };
        }
        this.publish({ type: 'waiting_again', generation: this.session.getGeneration(), reason: assessment.reason, instruction: buildHumanInterventionInstruction() }, runId);
      } catch (error) {
        if (isAbort(error, signal)) {
          this.session.fail();
          this.publish({ type: 'cancelled', generation: this.session.getGeneration() }, runId);
          return { status: 'cancelled' };
        }
        this.session.fail();
        this.publish({ type: 'session_lost', generation: this.session.getGeneration() }, runId);
        return { status: 'session_lost' };
      }
    }

    throw new Error('A clear observation does not require human intervention');
  }

  private publish(event: HumanControlEvent, runId: string): void {
    const complete = { ...event, runId } as HumanControlEvent;
    this.dependencies.onEvent?.(complete);
    this.dependencies.audit?.(complete);
    const mapped = event.type === 'waiting_for_human' ? 'waiting'
      : event.type === 'waiting_again' ? 'waiting_again'
      : event.type === 'resume_requested' ? 'resume_requested'
      : event.type === 'resuming' ? 'resuming'
      : event.type === 'replan_required' ? 'resumed'
      : event.type === 'cancelled' ? 'cancelled'
      : 'resume_failed';
    this.dependencies.trace?.emit({
      type: 'human_intervention', runId, event: mapped,
      ...(event.type === 'waiting_for_human' ? { reason: event.reason } : {}),
    });
  }

  private async awaitDecision(signal?: AbortSignal): Promise<HumanControlDecision> {
    if (signal?.aborted) return 'cancel';
    return new Promise<HumanControlDecision>((resolve) => {
      let settled = false;
      const finish = (decision: HumanControlDecision) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(decision);
      };
      const onAbort = () => finish('cancel');
      signal?.addEventListener('abort', onAbort, { once: true });
      void this.dependencies.decisionSource.waitForDecision(signal).then(
        (decision) => finish(decision),
        () => finish('cancel'),
      );
    });
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('aborted');
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted || error instanceof Error && error.message === 'aborted';
}
