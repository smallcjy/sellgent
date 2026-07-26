import {
  cleanupOwnedChrome,
  launchVisibleChrome,
  type ChromeLauncherConfig,
  type OwnedChrome,
} from './chromeLauncher.js';
import {
  validateBrowserCommandPermit,
  type BrowserCommandPermit,
  type BrowserSessionState,
} from './sessionTypes.js';
import type { BlockingReason, UncertainBlockingReason } from './blockingStateDetector.js';
import type {
  BrowserActionResult,
  BrowserCommandContext,
  BrowserDriver,
  PageObservation,
} from '../platform/browserDriver.js';

export type ManagedBrowserCommand =
  | { kind: 'open'; url: string }
  | { kind: 'click'; ref: string }
  | { kind: 'fill'; ref: string; value: string };

export class BrowserSessionError extends Error {
  constructor(readonly code: 'aborted' | 'permit_invalid' | 'state_invalid' | 'startup_failed' | 'unknown_outcome', message = browserSessionErrorMessage(code)) {
    super(message);
    this.name = 'BrowserSessionError';
  }
}

export interface BrowserSessionManagerDependencies {
  launcher?: (config?: ChromeLauncherConfig, signal?: AbortSignal) => Promise<OwnedChrome>;
  cleanup?: (owned: OwnedChrome, config?: ChromeLauncherConfig) => Promise<void>;
  randomId?: () => string;
  onState?: (state: BrowserSessionState, generation: number, reason?: string, runId?: string) => void;
}

export interface BrowserSessionManagerOptions {
  driver: BrowserDriver;
  launcherConfig?: ChromeLauncherConfig;
  dependencies?: BrowserSessionManagerDependencies;
}

/** Owns one visible Chrome process and serializes every managed browser command. */
export class BrowserSessionManager {
  private readonly driver: BrowserDriver;
  private readonly launcherConfig: ChromeLauncherConfig;
  private readonly launch: NonNullable<BrowserSessionManagerDependencies['launcher']>;
  private readonly cleanup: NonNullable<BrowserSessionManagerDependencies['cleanup']>;
  private sessionId: string;
  private readonly onState?: BrowserSessionManagerDependencies['onState'];
  private sessionName: string;
  private readonly randomId: NonNullable<BrowserSessionManagerDependencies['randomId']>;
  private state: BrowserSessionState = 'CLOSED';
  private generation = 0;
  private owned: OwnedChrome | undefined;
  private startPromise: Promise<void> | undefined;
  private commandTail: Promise<void> = Promise.resolve();
  private humanWaitRequested = false;
  private disconnected = false;
  private cleanupPromise: Promise<void> | undefined;
  private activeRunId: string | undefined;

  constructor(options: BrowserSessionManagerOptions) {
    this.driver = options.driver;
    this.launcherConfig = options.launcherConfig ?? {};
    this.launch = options.dependencies?.launcher ?? launchVisibleChrome;
    this.cleanup = options.dependencies?.cleanup ?? cleanupOwnedChrome;
    this.randomId = options.dependencies?.randomId ?? defaultRandomId;
    this.sessionId = this.randomId();
    this.onState = options.dependencies?.onState;
    this.sessionName = `sellgent-${this.sessionId}`;
  }

  getState(): BrowserSessionState { return this.state; }
  getGeneration(): number { return this.generation; }
  getSessionId(): string { return this.sessionId; }
  getSessionName(): string { return this.sessionName; }
  setActiveRun(runId: string | undefined): void { this.activeRunId = runId; }

  async ensureReady(signal?: AbortSignal): Promise<void> {
    if (this.state === 'READY' || this.state === 'AGENT_ACTIVE') return;
    if (this.startPromise) return this.startPromise;
    if (this.state !== 'CLOSED') throw new BrowserSessionError('state_invalid');
    this.startPromise = this.start(signal);
    return this.startPromise;
  }

  async start(signal?: AbortSignal): Promise<void> {
    this.transition('STARTING');
    try {
      throwIfAborted(signal);
      const owned = await this.launch(this.launcherConfig, signal);
      this.owned = owned;
      throwIfAborted(signal);
      await this.driver.connect(this.sessionName, owned.endpoint, signal);
      this.disconnected = false;
      assertChildAlive(owned);
      const connected = await this.driver.getConnectedEndpoint(this.sessionName, signal);
      if (connected.port !== owned.endpoint.port) {
        throw new BrowserSessionError('startup_failed');
      }
      await this.driver.observe({ sessionName: this.sessionName, signal });
      this.transition('READY');
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Browser session startup failed';
      this.transition('FAILED', reason);
      await this.disconnectAndCleanup();
      throw error instanceof BrowserSessionError ? error : new BrowserSessionError('startup_failed', reason);
    }
  }

  issueAgentActionPermit(): BrowserCommandPermit {
    this.assertCurrentPurpose('agent_action');
    return { sessionId: this.sessionId, generation: this.generation, purpose: 'agent_action' };
  }

  issueResumeObservationPermit(): BrowserCommandPermit {
    this.assertCurrentPurpose('resume_observation');
    return { sessionId: this.sessionId, generation: this.generation, purpose: 'resume_observation' };
  }

  authorize(permit: BrowserCommandPermit): boolean {
    return validateBrowserCommandPermit(permit, this.permitContext()).ok && !this.humanWaitRequested;
  }

  activateAgent(): void {
    if (this.state === 'AGENT_ACTIVE') return;
    if (this.state !== 'READY' && this.state !== 'RESUMING') throw new BrowserSessionError('state_invalid');
    this.transition('AGENT_ACTIVE');
  }

  beginResume(): void {
    if (this.state !== 'WAITING_FOR_HUMAN') throw new BrowserSessionError('state_invalid');
    this.humanWaitRequested = false;
    this.transition('RESUMING');
  }

  async run(command: ManagedBrowserCommand, permit: BrowserCommandPermit, signal?: AbortSignal): Promise<BrowserActionResult> {
    return this.serialize(async () => {
      this.assertExecutable(permit, signal);
      this.assertExecutable(permit, signal);
      const context: BrowserCommandContext = { sessionName: this.sessionName, signal };
      const result = command.kind === 'open'
        ? await this.driver.open(command.url, context)
        : command.kind === 'click'
          ? await this.driver.click(command.ref, context)
          : await this.driver.fill(command.ref, command.value, context);
      return result.status === 'unknown' && command.kind !== 'open'
        ? { status: 'unknown', error: result.error ?? browserSessionErrorMessage('unknown_outcome') }
        : result;
    });
  }

  async highlightTarget(target: import('../platform/browserDriver.js').BrowserTargetIdentity, permit: BrowserCommandPermit, signal?: AbortSignal): Promise<import('../platform/browserDriver.js').BrowserHighlightHandle> {
    return this.serialize(async () => {
      this.assertExecutable(permit, signal);
      return this.driver.highlightTarget(target, { sessionName: this.sessionName, signal });
    });
  }

  async clearHighlight(handle: import('../platform/browserDriver.js').BrowserHighlightHandle, permit: BrowserCommandPermit, signal?: AbortSignal): Promise<'cleared' | 'stale'> {
    return this.serialize(async () => {
      this.assertExecutable(permit, signal);
      return this.driver.clearHighlight(handle, { sessionName: this.sessionName, signal });
    });
  }

  async observe(permit: BrowserCommandPermit, signal?: AbortSignal): Promise<PageObservation> {
    return this.serialize(async () => {
      this.assertExecutable(permit, signal);
      this.assertExecutable(permit, signal);
      return this.driver.observe({ sessionName: this.sessionName, signal });
    });
  }

  /** Waits for the in-flight command, invalidates pending commands, then publishes WAITING. */
  async enterHumanWait(_reason: BlockingReason | UncertainBlockingReason): Promise<number> {
    if (this.state !== 'READY' && this.state !== 'AGENT_ACTIVE' && this.state !== 'RESUMING') {
      throw new BrowserSessionError('state_invalid');
    }
    this.humanWaitRequested = true;
    await this.commandTail;
    this.generation++;
    this.transition('WAITING_FOR_HUMAN');
    return this.generation;
  }

  complete(): void {
    if (this.state === 'CLOSED' || this.state === 'COMPLETED') return;
    this.transition('COMPLETED');
  }

  fail(): void {
    if (this.state === 'CLOSED' || this.state === 'FAILED') return;
    this.humanWaitRequested = true;
    this.generation++;
    this.transition('FAILED');
  }

  async close(): Promise<void> {
    if (this.state === 'CLOSED' && !this.owned) return;
    if (this.state !== 'CLOSED') this.transition('CLOSED');
    this.humanWaitRequested = true;
    this.generation++;
    await this.commandTail;
    await this.disconnectAndCleanup();
    this.owned = undefined;
    this.startPromise = undefined;
    this.cleanupPromise = undefined;
    this.disconnected = false;
    this.humanWaitRequested = false;
    this.sessionId = this.randomId();
    this.sessionName = `sellgent-${this.sessionId}`;
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.commandTail.then(operation, operation);
    this.commandTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private assertExecutable(permit: BrowserCommandPermit, signal?: AbortSignal): void {
    throwIfAborted(signal);
    const validation = validateBrowserCommandPermit(permit, this.permitContext());
    if (!validation.ok || this.humanWaitRequested) throw new BrowserSessionError('permit_invalid');
  }

  private assertCurrentPurpose(purpose: BrowserCommandPermit['purpose']): void {
    const permit: BrowserCommandPermit = { sessionId: this.sessionId, generation: this.generation, purpose };
    if (!validateBrowserCommandPermit(permit, this.permitContext()).ok || this.humanWaitRequested) {
      throw new BrowserSessionError('state_invalid');
    }
  }

  private permitContext() {
    return { sessionId: this.sessionId, generation: this.generation, state: this.state };
  }

  private transition(next: BrowserSessionState, reason?: string): void {
    const allowed: Readonly<Record<BrowserSessionState, readonly BrowserSessionState[]>> = {
      CLOSED: ['STARTING'], STARTING: ['READY', 'FAILED', 'CLOSED'],
      READY: ['AGENT_ACTIVE', 'WAITING_FOR_HUMAN', 'COMPLETED', 'FAILED', 'CLOSED'],
      AGENT_ACTIVE: ['WAITING_FOR_HUMAN', 'COMPLETED', 'FAILED', 'CLOSED'],
      WAITING_FOR_HUMAN: ['RESUMING', 'FAILED', 'CLOSED'],
      RESUMING: ['AGENT_ACTIVE', 'WAITING_FOR_HUMAN', 'FAILED', 'CLOSED'],
      COMPLETED: ['CLOSED'], FAILED: ['CLOSED'],
    };
    if (next !== this.state && !allowed[this.state].includes(next)) throw new BrowserSessionError('state_invalid');
    this.state = next;
    this.onState?.(next, this.generation, reason, this.activeRunId);
  }

  private async disconnectAndCleanup(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    this.cleanupPromise = (async () => {
      if (!this.disconnected) {
        this.disconnected = true;
        try { await this.driver.disconnect({ sessionName: this.sessionName }); } catch { /* Idempotent cleanup. */ }
      }
      const owned = this.owned;
      if (owned && owned.process.pid === owned.pid) {
        try { await this.cleanup(owned, this.launcherConfig); } catch { /* Idempotent cleanup. */ }
      }
    })();
    return this.cleanupPromise;
  }
}

function assertChildAlive(owned: OwnedChrome): void {
  if (owned.process.pid !== owned.pid || owned.process.exitCode !== null || owned.process.killed) {
    throw new BrowserSessionError('startup_failed');
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new BrowserSessionError('aborted');
}

function browserSessionErrorMessage(code: BrowserSessionError['code']): string {
  switch (code) {
    case 'aborted': return 'Browser command was cancelled';
    case 'permit_invalid': return 'Browser command is no longer authorized';
    case 'state_invalid': return 'Browser session is not available for that command';
    case 'unknown_outcome': return 'Browser action outcome is unknown';
    case 'startup_failed': return 'Browser session startup failed';
  }
}

function defaultRandomId(): string { return globalThis.crypto.randomUUID(); }
