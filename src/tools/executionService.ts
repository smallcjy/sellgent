import { confirmOperation, confirmStrong, decoratePreviewWithRisk, type AskFn, type OperationPreview } from '../confirm/confirm.js';
import { gateDecision, type GateSubject, type RiskThresholds } from '../agent/gate.js';
import type { Policy } from '../agent/policy.js';
import { UnknownWriteError } from '../platform/writeOutcome.js';
import type { BrowserCommandPermit } from '../browser/sessionTypes.js';
import type { BrowserTaskOutcome } from '../browser/browserTask.js';
import { BrowserSessionManager } from '../browser/browserSessionManager.js';
import { assessBlocking } from '../browser/blockingStateDetector.js';
import { locateElement } from '../skill/locator.js';
import { BrowserControlCoordinator } from '../browser/browserControlCoordinator.js';
import { TargetReviewCoordinator, type TargetReviewGrant } from '../authoring/targetReviewCoordinator.js';
import { buildTargetReviewPresentation, type TargetReviewAction, type TargetReviewPresentation } from '../authoring/targetReviewPresentation.js';
import type { AuthoringOutcome } from '../authoring/skillAuthoringService.js';
import type { BrowserDriver } from '../platform/browserDriver.js';
import { randomUUID } from 'node:crypto';
import { GovernedOperationLedger, OperationLog, type ActionSource, type OperationLogEntry, type ActionIntentAppendResult, type GovernedCloseResult } from '../logging/operationLog.js';
import type { BoundGovernedAction, GovernedSemanticActionInput } from '../governance/actionBinder.js';
import type { ActionAttempt, ActionIntent, GovernedTerminalOutcome, StagedLineageCommit, VerificationEvidence } from '../governance/lineage.js';
import type { Tool, ToolDeps, ToolRegistry } from './registry.js';

export interface ToolExecutionRequest {
  actionId: string;
  runId: string;
  source: ActionSource;
  rawInstructionDigest: string;
  toolCallId: string;
  toolName: string;
  rawArguments: string | unknown;
  governedAction?: GovernedSemanticActionInput;
  browserPermit?: BrowserCommandPermit;
  approvedBrowserTarget?: { action: 'click' | 'fill'; fingerprint: string };
  targetReviewGrant?: TargetReviewGrant;
  signal?: AbortSignal;
}

export type ToolExecutionResult =
  /** `executed` means an external effect was verified when `governedOutcome` is present. */
  | { status: 'executed'; content: string; browserOutcome?: BrowserTaskOutcome; governedOutcome?: GovernedTerminalOutcome }
  | { status: 'cancelled' | 'stale' | 'blocked' | 'failed'; reason: string; content: string; browserOutcome?: BrowserTaskOutcome; governedOutcome?: GovernedTerminalOutcome }
  | { status: 'replan_required'; reason: 'human_intervention_resumed'; freshObservation: unknown; content: string; browserOutcome?: BrowserTaskOutcome }
  | { status: 'unknown'; reason: string; content: string; browserOutcome?: BrowserTaskOutcome; governedOutcome?: GovernedTerminalOutcome }
  | { status: 'recovery_required'; reason: 'human_intervention' | 'control_state_invalid'; detail: string; content: string; browserOutcome?: BrowserTaskOutcome; governedOutcome?: GovernedTerminalOutcome }
  | { status: 'unresolved'; reason: string; semanticInputIds: readonly string[]; content: string; browserOutcome?: BrowserTaskOutcome }
  | { status: 'authoring_corrected'; correction: string; authoring: AuthoringOutcome; content: string; browserOutcome?: BrowserTaskOutcome };

export interface ToolExecutionControl {
  authorize(
    tool: Tool<any>,
    permit: BrowserCommandPermit | undefined,
    signal?: AbortSignal,
  ): Promise<ToolExecutionResult | { ok: true }> | ToolExecutionResult | { ok: true };
}

/** Production governance control plane. Active workspaces fail closed when semantic context is absent. */
export interface GovernedExecutionRuntime {
  mode?(): 'legacy' | 'governed' | 'blocked';
  readonly requiresSemanticContext?: boolean;
  refresh(request: ToolExecutionRequest): Promise<{ ok: true } | { ok: false; result: ToolExecutionResult }>;
  propagateStale(request: ToolExecutionRequest): Promise<void>;
  bind(request: ToolExecutionRequest, tool: Tool<any>, args: unknown): Promise<BoundGovernedAction>;
  /** Resolves semantic decision values into the handler's existing deterministic argument contract. */
  handlerArgs(binding: BoundGovernedAction, tool: Tool<any>, args: unknown, values: ReadonlyMap<string, unknown>): Promise<unknown> | unknown;
  revalidate(binding: BoundGovernedAction, request: ToolExecutionRequest): Promise<BoundGovernedAction>;
  verify(input: { request: ToolExecutionRequest; tool: Tool<any>; binding: BoundGovernedAction; attempt: ActionAttempt }): Promise<{ evidence: VerificationEvidence; outcome: GovernedTerminalOutcome }>;
  lineage(binding: BoundGovernedAction, targetReviewId: string, gateDecisionId: string, writeAuthorizationId: string): import('../governance/lineage.js').GovernanceLineageRefs;
  appendActionIntent?(input: import('../logging/operationLog.js').AppendActionIntentInput): Promise<ActionIntentAppendResult>;
  stageComplete?(intent: ActionIntent, attempt: ActionAttempt, evidence: VerificationEvidence, outcome: GovernedTerminalOutcome): StagedLineageCommit;
  appendStaged?(staged: StagedLineageCommit): Promise<GovernedCloseResult>;
  invalidateControl?(): void;
}

export interface ToolExecutionServiceDeps {
  registry: ToolRegistry;
  toolDeps: ToolDeps;
  policy: Policy;
  thresholds: RiskThresholds;
  ask: AskFn;
  log: OperationLog;
  control: ToolExecutionControl;
  /** Injected only when a selected Workspace supplies governed action context. */
  governance?: GovernedExecutionRuntime;
  trace?: { emit(input: import('../trace/types.js').TraceEventInput): void };
  browser?: {
    session: BrowserSessionManager;
    driver: BrowserDriver;
    coordinator: BrowserControlCoordinator;
    registerRun?: (sessionId: string, runId: string) => void;
    targetReview?: TargetReviewCoordinator;
    askTargetDecision?: (presentation: TargetReviewPresentation) => Promise<import('../authoring/targetReviewCoordinator.js').TargetReviewDecision>;
    /** Compatibility adapter for existing non-authoring consumers. */
    askTargetApproval?: (input: { page: string; action: 'click' | 'fill'; target: string }) => Promise<boolean>;
    onTargetCorrection?: (request: ToolExecutionRequest, correction: string) => Promise<AuthoringOutcome | undefined>;
  };
}

export class ToolExecutionService {
  private governance?: GovernedExecutionRuntime;

  constructor(private readonly deps: ToolExecutionServiceDeps) {
    this.governance = deps.governance;
  }

  attachGovernance(runtime: GovernedExecutionRuntime): void {
    if (this.governance && this.governance !== runtime) throw new Error('Governed execution runtime is already attached.');
    this.governance = runtime;
  }

  async execute(request: ToolExecutionRequest): Promise<ToolExecutionResult>;
  async execute(requests: ToolExecutionRequest[]): Promise<ToolExecutionResult[]>;
  async execute(request: ToolExecutionRequest | ToolExecutionRequest[]): Promise<ToolExecutionResult | ToolExecutionResult[]> {
    if (Array.isArray(request)) {
      const results: ToolExecutionResult[] = [];
      for (const item of request) results.push(await this.executeOne(item));
      return results;
    }
    return this.executeOne(request);
  }

  private async executeOne(request: ToolExecutionRequest): Promise<ToolExecutionResult> {
    const prepared = this.prepare(request);
    if ('result' in prepared) return this.terminal(request, prepared.result);

    const governance = this.deps.governance ?? this.governance;
    if (prepared.tool.kind !== 'read' && governance) {
      const mode = governance.mode?.() ?? 'governed';
      if (mode === 'blocked') return this.terminal(request, { status: 'recovery_required', reason: 'control_state_invalid', detail: 'Governed execution control is invalid.', content: 'Governed execution control is invalid. Start a new action cycle.' });
      if (mode === 'governed') {
        if (governance.requiresSemanticContext && !request.governedAction) return this.terminal(request, { status: 'unresolved', reason: 'governed_action_context_required', semanticInputIds: [], content: 'A governed semantic action is required for writes in the active Workspace.' });
        return this.executeGovernedWrite(request, prepared.tool, prepared.args, governance);
      }
    }

    const browserPrepared = await this.prepareBrowser(request, prepared.tool);
    if ('result' in browserPrepared) return this.terminal(request, browserPrepared.result, prepared.tool, browserPrepared.args);
    request = { ...request, browserPermit: browserPrepared.permit };

    const authorized = await this.deps.control.authorize(prepared.tool, request.browserPermit, request.signal);
    if (!('ok' in authorized && authorized.ok)) return this.terminal(request, authorized as ToolExecutionResult);

    if (prepared.tool.kind === 'read') return this.executeHandler(request, prepared.tool, prepared.args);

    const subject = await this.loadSubject(prepared.tool, prepared.args);
    if (subject.kind === 'unknown') {
      return this.terminal(request, this.result('blocked', 'browser_target_unavailable'), prepared.tool, prepared.args, subject);
    }
    const targetReview = await this.reviewBrowserTarget(request, prepared.tool, prepared.args);
    if ('result' in targetReview) return this.terminal(request, targetReview.result, prepared.tool, prepared.args, subject);
    if (targetReview.grant) request = { ...request, targetReviewGrant: targetReview.grant };
    const approvedTarget = await this.loadApprovedBrowserTarget(prepared.tool, prepared.args);
    if (isTargetReviewTool(prepared.tool) && this.deps.browser && !approvedTarget) {
      return this.terminal(request, this.result('blocked', 'browser_target_unavailable'), prepared.tool, prepared.args, subject);
    }
    const gate = gateDecision(prepared.tool, prepared.args, subject, this.deps.policy, this.deps.thresholds);
    const preview = decoratePreviewWithRisk(
      this.buildPreview(prepared.tool, prepared.args, subject),
      gate.effectiveRisk,
      gate.sensitive,
    );
    // Browser actions always require a human decision. Policy may influence non-browser writes,
    // but it cannot auto-approve state changes to an external page.
    const decision = isBrowserWriteTool(prepared.tool) ? forceHumanDecision(gate.decision) : gate.decision;
    if (!(await this.confirm(decision, preview))) {
      return this.terminal(request, this.result('cancelled', 'human_denied'));
    }

    const reauthorized = await this.deps.control.authorize(prepared.tool, request.browserPermit, request.signal);
    if (!('ok' in reauthorized && reauthorized.ok)) return this.terminal(request, reauthorized as ToolExecutionResult);
    const finalTarget = await this.revalidateTargetGrant(request, prepared.tool, prepared.args);
    if (finalTarget) return this.terminal(request, finalTarget, prepared.tool, prepared.args, subject, gate);
    if (approvedTarget) request = { ...request, approvedBrowserTarget: approvedTarget };
    return this.executeHandler(request, prepared.tool, prepared.args, subject, gate);
  }

  private async executeGovernedWrite(request: ToolExecutionRequest, tool: Tool<any>, args: any, governance: GovernedExecutionRuntime): Promise<ToolExecutionResult> {
    const ledger: GovernedLedgerRuntime = hasGovernedLedger(governance) ? governance : new GovernedOperationLedger(this.deps.log);
    const refreshed = await governance.refresh(request);
    if (!refreshed.ok) return refreshed.result;
    try { await governance.propagateStale(request); }
    catch (error) { return this.governedPreIntentFailure(error); }

    let binding: BoundGovernedAction;
    try {
      validateGovernedToolBinding(request, tool, args);
      binding = await governance.bind(request, tool, args);
    }
    catch (error) { return this.governedPreIntentFailure(error); }

    try {
      const browserPrepared = await this.prepareBrowser(request, tool);
      if ('result' in browserPrepared) return browserPrepared.result;
      request = { ...request, browserPermit: browserPrepared.permit };

      const authorized = await this.deps.control.authorize(tool, request.browserPermit, request.signal);
      if (!('ok' in authorized && authorized.ok)) return authorized as ToolExecutionResult;

      const subject = await this.loadSubject(tool, args);
      if (subject.kind === 'unknown') return this.result('blocked', 'browser_target_unavailable');
      const targetReview = await this.reviewBrowserTarget(request, tool, args);
      if ('result' in targetReview) return targetReview.result;
      if (targetReview.grant) request = { ...request, targetReviewGrant: targetReview.grant };

      const gate = gateDecision(tool, args, subject, this.deps.policy, this.deps.thresholds);
      const preview = decoratePreviewWithRisk(this.buildPreview(tool, args, subject), gate.effectiveRisk, gate.sensitive);
      const decision = isBrowserWriteTool(tool) ? forceHumanDecision(gate.decision) : gate.decision;
      if (!(await this.confirm(decision, preview))) return this.result('cancelled', 'human_denied');

      const reauthorized = await this.deps.control.authorize(tool, request.browserPermit, request.signal);
      if (!('ok' in reauthorized && reauthorized.ok)) return reauthorized as ToolExecutionResult;
      const finalTarget = await this.revalidateTargetGrant(request, tool, args);
      if (finalTarget) return finalTarget;
      try { binding = await governance.revalidate(binding, request); }
      catch (error) { return this.governedPreIntentFailure(error); }

      const targetReviewId = request.targetReviewGrant?.targetReviewId ?? `target:none:${request.actionId}`;
      const gateDecisionId = `gate:${request.actionId}:${gate.effectiveRisk}:${gate.decision}`;
      const writeAuthorizationId = `authorization:${request.actionId}:${decision}`;
      const intentResult = await ledger.appendActionIntent({
        intentId: randomUUID(), actionId: request.actionId, taskId: binding.context.taskId, bindingDigest: binding.bindingDigest,
        lineage: governance.lineage(binding, targetReviewId, gateDecisionId, writeAuthorizationId), reasonCode: 'authorized', safeSummary: tool.name,
      });
      if (!intentResult.ok) return this.result('failed', intentResult.reasonCode);

      let attempt: ActionAttempt;
      let handlerValue: unknown;
      try {
        handlerValue = await binding.withHandlerValues(async values => {
          const injected = await governance.handlerArgs(binding, tool, args, values);
          const reparsed = tool.argsSchema.safeParse(injected);
          if (!reparsed.success) throw new Error('governed_handler_arguments_invalid');
          return tool.handler(reparsed.data as any, {
            ...this.deps.toolDeps, execution: { runId: request.runId, actionId: request.actionId, signal: request.signal, ...(request.targetReviewGrant ? { targetReviewGrant: request.targetReviewGrant } : {}) },
          });
        });
        const handlerResult = classifyHandlerResult(handlerValue);
        attempt = { recordType: 'action_attempt', attemptId: randomUUID(), intentId: intentResult.intent.intentId, actionId: request.actionId, taskId: binding.context.taskId,
          transportStatus: handlerResult?.status === 'unknown' ? 'unknown' : handlerResult ? 'known_failed' : 'issued', mayHaveChangedExternalState: !handlerResult || handlerResult.status === 'unknown', reasonCode: handlerResult ? ('reason' in handlerResult ? handlerResult.reason : 'handler_failed') : 'issued' };
      } catch (error) {
        attempt = { recordType: 'action_attempt', attemptId: randomUUID(), intentId: intentResult.intent.intentId, actionId: request.actionId, taskId: binding.context.taskId,
          transportStatus: error instanceof UnknownWriteError ? 'unknown' : 'known_failed', mayHaveChangedExternalState: error instanceof UnknownWriteError, reasonCode: error instanceof Error ? error.message : 'handler_failed' };
      }
      let verified: { evidence: VerificationEvidence; outcome: GovernedTerminalOutcome };
      if (attempt.transportStatus === 'issued') {
        try { verified = await governance.verify({ request, tool, binding, attempt }); }
        catch { verified = indeterminateVerification(attempt, 'verification_unavailable'); }
      } else verified = governedTransportResult(attempt);
      if (verified.outcome.status === 'recovery_required') governance.invalidateControl?.();
      const close = await ledger.appendStaged(ledger.stageComplete(intentResult.intent, attempt, verified.evidence, verified.outcome));
      if (!close.ok && close.outcome.status === 'recovery_required') governance.invalidateControl?.();
      // Handler completion is only an attempt fact; the derived browser completion below
      // is emitted only after the governed verifier returned externally satisfied evidence.
      return withBrowserOutcome(governedResult(close.outcome), tool);
    } finally {
      binding.dispose();
    }
  }

  private governedPreIntentFailure(error: unknown): ToolExecutionResult {
    const reason = error instanceof Error ? error.message : 'governance_control_invalid';
    return { status: 'unresolved', reason, semanticInputIds: [], content: reason };
  }

  private async prepareBrowser(
    request: ToolExecutionRequest,
    tool: Tool<any>,
  ): Promise<{ permit?: BrowserCommandPermit; args?: unknown } | { result: ToolExecutionResult; args?: unknown }> {
    if (!isBrowserTool(tool) || !this.deps.browser) return {};
    const browser = this.deps.browser;

    try {
      browser.session.setActiveRun(request.runId);
      browser.registerRun?.(browser.session.getSessionId(), request.runId);
      await browser.session.ensureReady(request.signal);
      browser.session.activateAgent();
      const permit = browser.session.issueAgentActionPermit();
      this.deps.toolDeps.browser = browser.driver;
      this.deps.toolDeps.browserSession = browser.session;
      this.deps.toolDeps.browserContext = { sessionName: browser.session.getSessionName(), signal: request.signal };
      this.deps.toolDeps.browserPermit = permit;
      this.deps.trace?.emit({ type: 'browser_session', sessionId: browser.session.getSessionId(), state: browser.session.getState() });

      const observation = await browser.session.observe(permit, request.signal);
      const assessment = assessBlocking(observation);
      // A fresh session may legitimately be parked at about:blank. The first navigation
      // establishes the page identity that later actions must assess fail-closed.
      if (assessment.kind === 'clear' || tool.name === 'navigate_to' && isInitialBlank(observation)) return { permit };

      const outcome = await browser.coordinator.coordinate(assessment, request.signal, request.runId);
      if (outcome.status === 'replan_required') {
        return { result: { status: 'replan_required', reason: 'human_intervention_resumed', freshObservation: outcome.observation, content: 'Browser state changed after human intervention. Reassess the page before taking another action.' } };
      }
      return { result: this.result(outcome.status === 'cancelled' ? 'cancelled' : 'failed', outcome.status === 'cancelled' ? 'human_cancelled' : 'browser_session_lost', outcome.status === 'cancelled'
        ? { status: 'cancelled', reason: 'human_cancelled' }
        : { status: 'failed', reason: 'recovery_failed' }) };
    } catch (error) {
      if (request.signal?.aborted) {
        return { result: this.result('cancelled', error instanceof Error ? error.message : 'Browser command was cancelled', { status: 'cancelled', reason: 'user_interrupted' }) };
      }
      return { result: this.result('failed', error instanceof Error ? error.message : 'Browser session startup failed', { status: 'not_started', reason: 'startup_failed' }) };
    }
  }

  private prepare(request: ToolExecutionRequest): { tool: Tool<any>; args: any } | { result: ToolExecutionResult } {
    const tool = this.deps.registry.get(request.toolName);
    if (!tool) return { result: this.result('failed', `Unknown tool: ${request.toolName}`) };
    let raw: unknown = request.rawArguments;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { return { result: this.result('failed', 'Invalid tool arguments JSON') }; }
    }
    const parsed = tool.argsSchema.safeParse(raw);
    if (!parsed.success) return { result: this.result('failed', `Invalid tool arguments: ${parsed.error.message}`) };
    return { tool, args: parsed.data };
  }

  private async loadSubject(tool: Tool<any>, args: any): Promise<GateSubject> {
    try {
      if (tool.name === 'navigate_to' && this.deps.browser) {
        return { kind: 'browser', page: redactedPage(args.url) };
      }
      if (isTargetReviewTool(tool) && this.deps.browser) {
        const permit = this.deps.toolDeps.browserPermit;
        if (!permit) return { kind: 'unknown' };
        const page = await this.deps.browser.session.observe(permit);
        const location = await locateElement({
          action: tool.name === 'fill_field' ? 'fill' : 'click',
          description: args.element_description,
          pageHints: { url_pattern: '*' },
          snapshot: { origin: page.origin ?? page.url, refs: { ...page.refs } },
        });
        if (location.status !== 'found') return { kind: 'unknown' };
        return {
          kind: 'browser',
          page: redactedPage(page.url),
          element: { description: location.element.name ?? location.element.description, role: location.element.role },
        };
      }
      if (tool.loadSubject) return await tool.loadSubject(args, this.deps.toolDeps);
      if (tool.loadCurrent) return { kind: 'product', current: await tool.loadCurrent(args, this.deps.toolDeps) as any };
      const productId = args?.productId;
      if (typeof productId === 'string') return { kind: 'product', current: await this.deps.toolDeps.product.get(productId) ?? undefined };
    } catch { /* subject failures intentionally become unknown */ }
    return { kind: 'unknown' };
  }

  private async revalidateTargetGrant(request: ToolExecutionRequest, tool: Tool<any>, args: any): Promise<ToolExecutionResult | undefined> {
    if (!isTargetReviewTool(tool) || !this.deps.browser || !request.targetReviewGrant) return undefined;
    const permit = this.deps.toolDeps.browserPermit;
    const coordinator = this.deps.browser.targetReview;
    if (!permit || !coordinator) return this.result('blocked', 'browser_target_review_unavailable');
    try {
      const page = await this.deps.browser.session.observe(permit, request.signal);
      const action = tool.name === 'fill_field' ? 'fill' : 'click';
      const location = await locateElement({ action, description: args.element_description, pageHints: { url_pattern: '*' }, snapshot: { origin: page.origin ?? page.url, refs: { ...page.refs } } });
      if (location.status !== 'found') return this.result('stale', 'browser_target_changed');
      const target = page.targets?.[location.element.ref];
      if (!target || !coordinator.consumeIfExactMatch(request.targetReviewGrant, {
        sessionId: this.deps.browser.session.getSessionId(), browserGeneration: this.deps.browser.session.getGeneration(), ...target,
      })) return this.result('stale', 'browser_target_review_stale');
    } catch {
      return this.result('stale', 'browser_target_review_stale');
    }
    return undefined;
  }

  private async reviewBrowserTarget(request: ToolExecutionRequest, tool: Tool<any>, args: any): Promise<{ grant?: TargetReviewGrant } | { result: ToolExecutionResult }> {
    if (!isTargetReviewTool(tool) || !this.deps.browser) return {};
    const coordinator = this.deps.browser.targetReview;
    const decide = this.deps.browser.askTargetDecision
      ?? (this.deps.browser.askTargetApproval
        ? async (presentation: TargetReviewPresentation) => (await this.deps.browser!.askTargetApproval!({
          page: presentation.pageState,
          action: presentation.proposedAction === 'Fill a field' ? 'fill' : 'click',
          target: presentation.target,
        })) ? 'approve' as const : 'reject' as const
        : undefined);
    const permit = this.deps.toolDeps.browserPermit;
    if (!coordinator || !decide || !permit) return { result: this.result('blocked', 'browser_target_review_unavailable') };
    try {
      const page = await this.deps.browser.session.observe(permit, request.signal);
      const action: TargetReviewAction = tool.name === 'fill_field' ? 'fill' : 'click';
      const location = await locateElement({ action, description: args.element_description, pageHints: { url_pattern: '*' }, snapshot: { origin: page.origin ?? page.url, refs: { ...page.refs } } });
      if (location.status !== 'found') return { result: this.result('blocked', 'browser_target_unavailable') };
      const target = page.targets?.[location.element.ref];
      if (!target) return { result: this.result('blocked', 'browser_target_identity_unavailable') };
      const presentation = buildTargetReviewPresentation({
        pageUrl: page.url,
        action,
        target: location.element.name ?? location.element.description,
      });
      const outcome = await coordinator.review({
        actionId: request.actionId, sessionId: this.deps.browser.session.getSessionId(), browserGeneration: this.deps.browser.session.getGeneration(), target,
        context: { sessionName: this.deps.browser.session.getSessionName(), signal: request.signal },
        decide: () => decide(presentation),
      });
      if (outcome.status === 'corrected') {
        const authoring = await this.deps.browser.onTargetCorrection?.(request, outcome.correction);
        return { result: {
          status: 'authoring_corrected',
          correction: outcome.correction,
          authoring: authoring ?? { status: 'failed', phase: 'generation', reason: 'target_correction_unavailable' },
          content: 'The target correction invalidated the original action. Review the revised Skill preview before validation can resume.',
        } };
      }
      return outcome.status === 'approved' ? { grant: outcome.grant } : { result: this.result(outcome.status === 'rejected' || outcome.status === 'cancelled' ? 'cancelled' : 'stale', outcome.reason) };
    } catch (error) {
      return { result: this.result('failed', error instanceof Error ? error.message : 'Browser target review failed') };
    }
  }

  private async loadApprovedBrowserTarget(tool: Tool<any>, args: any): Promise<{ action: 'click' | 'fill'; fingerprint: string } | undefined> {
    try {
      if (!isTargetReviewTool(tool) || !this.deps.browser) return undefined;
      const permit = this.deps.toolDeps.browserPermit;
      if (!permit) return undefined;
      const page = await this.deps.browser.session.observe(permit);
      const action = tool.name === 'fill_field' ? 'fill' : 'click';
      const location = await locateElement({
        action,
        description: args.element_description,
        pageHints: { url_pattern: '*' },
        snapshot: { origin: page.origin ?? page.url, refs: { ...page.refs } },
      });
      return location.status === 'found' ? { action, fingerprint: location.element.fingerprint } : undefined;
    } catch {
      return undefined;
    }
  }

  private buildPreview(tool: Tool<any>, args: any, subject: GateSubject): OperationPreview {
    if (tool.buildPreview) return tool.buildPreview(args, subject);
    if (subject.kind === 'browser') {
      const target = subject.element?.description ?? 'Unknown element';
      return { kind: 'browser', action: tool.name === 'fill_field' ? 'Fill field' : 'Click element', page: `${subject.page.origin}${subject.page.path}`, target, change: tool.name === 'fill_field' ? '<REDACTED VALUE>' : 'Click' };
    }
    return { kind: 'browser', action: 'Click element', page: 'Unknown page', target: 'Unknown element', change: '<REDACTED>' };
  }

  private async confirm(decision: 'auto_approve' | 'confirm' | 'double_confirm' | 'deny', preview: OperationPreview): Promise<boolean> {
    if (decision === 'auto_approve') return true;
    if (decision === 'deny') return false;
    if (!(await confirmOperation(preview, this.deps.ask))) return false;
    return decision !== 'double_confirm' || confirmStrong(preview, this.deps.ask);
  }

  private async executeHandler(request: ToolExecutionRequest, tool: Tool<any>, args: any, subject?: GateSubject, gate?: ReturnType<typeof gateDecision>): Promise<ToolExecutionResult> {
    try {
      if (request.signal?.aborted) return this.terminal(request, this.result('cancelled', 'user_interrupted'), tool, args, subject, gate);
      const handlerDeps: ToolDeps = {
        ...this.deps.toolDeps,
        execution: {
          runId: request.runId,
          actionId: request.actionId,
          signal: request.signal,
          ...(request.approvedBrowserTarget ? { approvedBrowserTarget: request.approvedBrowserTarget } : {}),
          ...(request.targetReviewGrant ? { targetReviewGrant: request.targetReviewGrant } : {}),
        },
      };
      const value = await tool.handler(args, handlerDeps);
      const handlerResult = classifyHandlerResult(value);
      if (handlerResult) return this.terminal(request, handlerResult, tool, args, subject, gate);
      const after = await this.assessPostAction(request, tool);
      if (after) return this.terminal(request, after, tool, args, subject, gate);
      return this.terminal(request, { status: 'executed', content: JSON.stringify(value) }, tool, args, subject, gate);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result = error instanceof UnknownWriteError
        ? this.result('unknown', message, { status: 'unknown', reason: 'write_outcome_unknown' })
        : this.result('failed', message);
      return this.terminal(request, result, tool, args, subject, gate);
    }
  }

  private async assessPostAction(request: ToolExecutionRequest, tool: Tool<any>): Promise<ToolExecutionResult | undefined> {
    if (!isBrowserTool(tool) || !this.deps.browser) return undefined;
    try {
      const permit = this.deps.browser.session.issueAgentActionPermit();
      const observation = await this.deps.browser.session.observe(permit, request.signal);
      const assessment = assessBlocking(observation);
      if (assessment.kind === 'clear') return undefined;
      const outcome = await this.deps.browser.coordinator.coordinate(assessment, request.signal, request.runId);
      if (outcome.status === 'replan_required') {
        return { status: 'replan_required', reason: 'human_intervention_resumed', freshObservation: outcome.observation, content: 'Browser state changed after the action. Reassess the page before taking another action.' };
      }
      return this.result(outcome.status === 'cancelled' ? 'cancelled' : 'failed', outcome.status === 'cancelled' ? 'human_cancelled' : 'browser_session_lost', outcome.status === 'cancelled'
        ? { status: 'cancelled', reason: 'human_cancelled' }
        : { status: 'failed', reason: 'recovery_failed' });
    } catch (error) {
      if (request.signal?.aborted) {
        return this.result('cancelled', error instanceof Error ? error.message : 'Browser command was cancelled', { status: 'cancelled', reason: 'user_interrupted' });
      }
      return this.result('failed', error instanceof Error ? error.message : 'Browser observation failed after action', { status: 'failed', reason: 'observation_failed' });
    }
  }

  private result(status: Exclude<ToolExecutionResult['status'], 'executed' | 'replan_required' | 'recovery_required' | 'unresolved'>, reason: string, browserOutcome?: BrowserTaskOutcome): ToolExecutionResult {
    return { status, reason, content: status === 'unknown' ? 'The operation outcome is unknown. Do not retry automatically.' : reason, ...(browserOutcome ? { browserOutcome } : {}) } as ToolExecutionResult;
  }

  private async terminal(request: ToolExecutionRequest, result: ToolExecutionResult, tool?: Tool<any>, args?: unknown, subject?: GateSubject, gate?: ReturnType<typeof gateDecision>): Promise<ToolExecutionResult> {
    result = withBrowserOutcome(result, tool);
    const entry: OperationLogEntry = {
      recordType: 'write_operation' as const, actionId: request.actionId, runId: request.runId, source: request.source,
      timestamp: new Date().toISOString(), rawInstruction: request.rawInstructionDigest,
      toolCall: { name: tool?.name ?? request.toolName, args: redactToolArgs(tool?.name ?? request.toolName, args ?? request.rawArguments) },
      before: subject ?? null, after: null,
      status: result.status === 'executed' ? 'executed' : result.status === 'cancelled' ? 'cancelled' : result.status === 'unknown' ? 'unknown' : 'failed',
      ...(gate ? { risk: gate.effectiveRisk, decision: gate.decision } : {}),
      ...(result.status === 'executed' ? {} : { error: 'reason' in result ? result.reason : 'execution_failed' }),
    };
    try { await this.deps.log.append(entry); } catch {
      return this.result('failed', 'audit_append_failed');
    }
    this.deps.trace?.emit({
      type: 'browser_action_terminal',
      actionId: request.actionId,
      status: result.status === 'authoring_corrected' || result.status === 'recovery_required' || result.status === 'unresolved' ? 'cancelled' : result.status,
    });
    return result;
  }
}

interface GovernedLedgerRuntime {
  appendActionIntent(input: import('../logging/operationLog.js').AppendActionIntentInput): Promise<ActionIntentAppendResult>;
  stageComplete(intent: ActionIntent, attempt: ActionAttempt, evidence: VerificationEvidence, outcome: GovernedTerminalOutcome): StagedLineageCommit;
  appendStaged(staged: StagedLineageCommit): Promise<GovernedCloseResult>;
}

function hasGovernedLedger(runtime: GovernedExecutionRuntime): runtime is GovernedExecutionRuntime & GovernedLedgerRuntime {
  return typeof runtime.appendActionIntent === 'function' && typeof runtime.stageComplete === 'function' && typeof runtime.appendStaged === 'function';
}

function indeterminateVerification(attempt: ActionAttempt, reasonCode: string): { evidence: VerificationEvidence; outcome: GovernedTerminalOutcome } {
  const evidence: VerificationEvidence = {
    recordType: 'verification_evidence', evidenceId: randomUUID(), intentId: attempt.intentId, attemptId: attempt.attemptId,
    actionId: attempt.actionId, taskId: attempt.taskId, verdict: 'indeterminate', reasonCode,
  };
  return { evidence, outcome: { status: 'unknown', actionId: attempt.actionId, reasonCode } };
}

function governedTransportResult(attempt: ActionAttempt): { evidence: VerificationEvidence; outcome: GovernedTerminalOutcome } {
  const unknown = attempt.transportStatus === 'unknown';
  const evidence: VerificationEvidence = {
    recordType: 'verification_evidence', evidenceId: randomUUID(), intentId: attempt.intentId, attemptId: attempt.attemptId,
    actionId: attempt.actionId, taskId: attempt.taskId, verdict: unknown ? 'transport_unknown' : 'known_failed', reasonCode: attempt.reasonCode,
  };
  return { evidence, outcome: unknown
    ? { status: 'unknown', actionId: attempt.actionId, reasonCode: attempt.reasonCode }
    : { status: 'failure', actionId: attempt.actionId, evidenceId: evidence.evidenceId, reasonCode: attempt.reasonCode } };
}

function governedResult(outcome: GovernedTerminalOutcome): ToolExecutionResult {
  switch (outcome.status) {
    // A governed `executed` result is reachable only through satisfied external evidence.
    case 'success': return { status: 'executed', content: JSON.stringify(outcome), governedOutcome: outcome };
    case 'failure': return { status: 'failed', reason: outcome.reasonCode, content: outcome.reasonCode, governedOutcome: outcome };
    case 'unknown': return { status: 'unknown', reason: outcome.reasonCode, content: 'The operation outcome is unknown. Do not retry automatically.', governedOutcome: outcome };
    case 'recovery_required': return { status: 'recovery_required', reason: outcome.reasonCode, detail: outcome.detail, content: outcome.detail, governedOutcome: outcome };
  }
}

function validateGovernedToolBinding(request: ToolExecutionRequest, tool: Tool<any>, args: unknown): void {
  const governed = request.governedAction;
  if (!governed) return;
  const record = args && typeof args === 'object' ? args as Record<string, unknown> : {};
  const expectedAction = tool.name === 'fill_field' ? 'fill'
    : tool.name === 'click_element' ? 'click'
      : tool.name === 'navigate_to' ? 'navigate'
        : tool.name;
  if (normalizeSemantic(governed.semanticAction) !== normalizeSemantic(expectedAction)) throw new Error('governed_action_tool_mismatch');
  const knownTargetTool = tool.name === 'navigate_to' || tool.name === 'fill_field' || tool.name === 'click_element';
  const argumentTarget = tool.name === 'navigate_to' ? record.url : record.element_description ?? record.objectIdentity ?? record.productId ?? record.orderId;
  if (knownTargetTool && (typeof argumentTarget !== 'string' || normalizeSemantic(argumentTarget) !== normalizeSemantic(governed.semanticTarget))) throw new Error('governed_action_target_mismatch');
  const effect = governed.expectedEffect;
  if ('semanticTarget' in effect && normalizeSemantic(effect.semanticTarget) !== normalizeSemantic(governed.semanticTarget)) throw new Error('governed_effect_target_mismatch');
  if (effect.kind === 'navigation_matches' && tool.name !== 'navigate_to') throw new Error('governed_effect_tool_mismatch');
  if (effect.kind === 'field_value_equals' && tool.name !== 'fill_field') throw new Error('governed_effect_tool_mismatch');
}
function normalizeSemantic(value: string): string { return value.trim().toLowerCase().replace(/[\s_-]+/g, ' '); }

function isBrowserTool(tool: Tool<any>): boolean {
  return tool.name === 'navigate_to' || isBrowserWriteTool(tool);
}

function isBrowserWriteTool(tool: Tool<any>): boolean {
  return tool.kind === 'page_write' || isTargetReviewTool(tool);
}

function isTargetReviewTool(tool: Tool<any>): boolean {
  return tool.name === 'click_element' || tool.name === 'fill_field';
}

function forceHumanDecision(decision: 'auto_approve' | 'confirm' | 'double_confirm' | 'deny'): 'confirm' | 'double_confirm' | 'deny' {
  return decision === 'auto_approve' ? 'confirm' : decision;
}

function isInitialBlank(observation: { url?: string }): boolean {
  return observation.url === 'about:blank';
}

function redactedPage(url: string): { origin: string; path: string } {
  try {
    const parsed = new URL(url);
    return { origin: parsed.origin, path: parsed.pathname || '/' };
  } catch {
    throw new Error('Browser page identity was unavailable');
  }
}

function redactToolArgs(toolName: string, args: unknown): unknown {
  const sanitized = sanitizeToolArgs(args);
  if (toolName !== 'navigate_to' || !sanitized || typeof sanitized !== 'object') return sanitized;
  const record = sanitized as Record<string, unknown>;
  return { ...record, url: redactUrl(record.url) };
}

function withBrowserOutcome(result: ToolExecutionResult, tool: Tool<any> | undefined): ToolExecutionResult {
  if (!tool || (!isBrowserTool(tool) && tool.name !== 'execute_skill') || result.browserOutcome) return result;
  if (result.status === 'executed') return { ...result, ...(isBrowserTool(tool) ? { browserOutcome: { status: 'completed', reason: 'completed' } } : {}) };
  if (result.status === 'unknown') return { ...result, browserOutcome: { status: 'unknown', reason: 'write_outcome_unknown' } };
  if (result.status === 'cancelled') return { ...result, browserOutcome: { status: 'cancelled', reason: 'user_interrupted' } };
  return { ...result, browserOutcome: { status: 'failed', reason: 'target_not_achieved' } };
}

function classifyHandlerResult(value: unknown): ToolExecutionResult | undefined {
  if (!value || typeof value !== 'object' || !('success' in value) || (value as { success?: unknown }).success !== false) return undefined;
  const result = value as { error?: unknown; status?: unknown };
  const reason = typeof result.error === 'string' && result.error ? result.error : 'Tool reported failure';
  return result.status === 'unknown'
    ? { status: 'unknown', reason, content: 'The operation outcome is unknown. Do not retry automatically.' }
    : { status: 'failed', reason, content: reason };
}

function sanitizeToolArgs(value: unknown, key?: string): unknown {
  if (key && /(?:token|code|password|passcode|secret|otp|captcha|verification.?code|auth(?:orization)?|credential|api.?key)/i.test(key)) return '<REDACTED VALUE>';
  if (Array.isArray(value)) return value.map((item) => sanitizeToolArgs(item));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, child]) => [name, sanitizeToolArgs(child, name)]));
}

function redactUrl(value: unknown): unknown {
  if (typeof value !== 'string') return '<REDACTED URL>';
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname || '/'}#${digestUrlPath(parsed.pathname || '/')}`;
  } catch {
    return '<REDACTED URL>';
  }
}

function digestUrlPath(path: string): string {
  let hash = 2166136261;
  for (const char of path) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (hash >>> 0).toString(16);
}
