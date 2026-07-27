#!/usr/bin/env node
/**
 * CLI Entry Point - Web Operator Agent (v0.7.1)
 *
 * Restored conversational architecture: CLI → Kernel → agent/loop.ts
 * Skills are integrated as tools (list_skills, execute_skill), invoked during dialogue.
 *
 * Usage: npm start
 */

import { loadConfig } from './config/config.js';
import { OpenAiClient } from './llm/client.js';
import { ToolRegistry } from './tools/registry.js';
import { navigateTool } from './tools/navigate.js';
import { fillFieldTool } from './tools/fillField.js';
import { clickElementTool } from './tools/clickElement.js';
import { listSkillsTool } from './tools/listSkills.js';
import { executeSkillTool } from './tools/executeSkill.js';
import { authorSkillTool } from './tools/authorSkill.js';
import { SkillAuthoringService } from './authoring/skillAuthoringService.js';
import { LlmSkillCandidateGenerator } from './authoring/candidateGenerator.js';
import { SkillRepository } from './skill/repository.js';
import { executeSkill } from './skill/executor.js';
import { createKernel } from './kernel/kernel.js';
import { Cli } from './cli/cli.js';
import { OperationLog } from './logging/operationLog.js';
import { JsonlSessionStore } from './session/jsonlSessionStore.js';
import { makeDefaultPolicy } from './agent/policy.js';
import { RejectStreak } from './agent/rejectStreak.js';
import { contextBudget } from './config/config.js';
import { NoopTraceSink } from './trace/sinks.js';
import { TraceEmitter } from './trace/emitter.js';
import { AgentBrowserDriver } from './platform/agentBrowserDriver.js';
import { BrowserSessionManager } from './browser/browserSessionManager.js';
import { BrowserControlCoordinator, type HumanControlEvent } from './browser/browserControlCoordinator.js';
import { ToolExecutionService } from './tools/executionService.js';
import { TargetReviewCoordinator, type TargetReviewDecision } from './authoring/targetReviewCoordinator.js';
import { renderTargetReviewPresentation, type TargetReviewPresentation } from './authoring/targetReviewPresentation.js';
import { InMemoryEphemeralRuntimeInputChannel } from './authoring/ephemeralRuntimeInputChannel.js';
import type { ToolDeps } from './tools/registry.js';

async function main(): Promise<void> {
  // 1. Load configuration
  let config;
  try {
    config = loadConfig();
  } catch (error: any) {
    console.error('Configuration error:', error.message);
    console.error('');
    console.error('Please ensure:');
    console.error('  1. .env file exists with LLM_API_KEY');
    console.error('  2. LLM_BASE_URL and LLM_MODEL are set (or use defaults)');
    console.error('');
    console.error('Example .env:');
    console.error('  LLM_API_KEY=sk-...');
    console.error('  LLM_BASE_URL=https://api.openai.com/v1');
    console.error('  LLM_MODEL=gpt-4');
    process.exit(1);
  }

  // 2. Setup CLI and UI
  const cli = new Cli(config.ctrlCExitWindowMs, config.session.inputHistoryFile);
  const ui = cli.buildUI();

  // 3. Create LLM client
  const llm = new OpenAiClient({
    apiKey: config.llm.apiKey,
    baseURL: config.llm.baseURL,
    model: config.llm.model,
    timeoutMs: config.llm.timeoutMs,
    retry: config.retry,
  });

  // 4. Register tools (3 web operations + 2 Skill tools)
  const registry = new ToolRegistry();
  registry.register(navigateTool);
  registry.register(fillFieldTool);
  registry.register(clickElementTool);
  registry.register(listSkillsTool);
  registry.register(executeSkillTool);
  registry.register(authorSkillTool);

  // 5. Setup dependencies (minimal for web operation agent)
  const log = new OperationLog(config.logFile);
  const sessionStore = new JsonlSessionStore(config.session.sessionFile);
  const policy = makeDefaultPolicy(config.gate.lowAutoApprove);
  const thresholds = {
    priceDropHighPct: config.gate.priceDropHighPct,
    priceDropGatePct: config.gate.priceDropGatePct,
    stockChangeHighPct: config.gate.stockChangeHighPct,
  };
  const rejectStreak = new RejectStreak(config.gate.rejectThreshold);
  const trace = config.trace.enabled ? new NoopTraceSink() : new NoopTraceSink(); // Simplified for v0.7.1
  const browserTrace = new TraceEmitter(trace, (message) => ui.onNotice(message));

  const browserDriver = new AgentBrowserDriver({ commandTimeout: config.browser?.commandTimeout });
  const browserSession = new BrowserSessionManager({
    driver: browserDriver,
    dependencies: {
      onState: (state, _generation, _reason, runId) => {
        browserTrace.emit({ type: 'browser_session', sessionId: browserSession.getSessionId(), state });
        const event = state === 'STARTING' ? 'starting' : state === 'READY' ? 'ready' : state === 'COMPLETED' ? 'completed' : state === 'CLOSED' ? 'closed' : state === 'FAILED' ? 'failed' : undefined;
        if (event) {
          void log.append({ recordType: 'browser_control', timestamp: new Date().toISOString(), eventId: crypto.randomUUID(), sessionId: browserSession.getSessionId(), generation: browserSession.getGeneration(), actor: 'system', ...(runId ? { runId } : {}), event }).catch(() => ui.onNotice('Browser audit could not be recorded.'));
        }
      },
    },
    launcherConfig: {
      chromePath: config.browser?.chromePath,
      startupTimeoutMs: config.browser?.startupTimeoutMs,
      cleanupTimeoutMs: config.browser?.cleanupTimeoutMs,
    },
  });
  const toolDeps: ToolDeps = {
    product: null as any,
    order: null as any,
    llm,
    registry,
  };
  const auditControl = async (event: HumanControlEvent) => {
    await log.append({
      recordType: 'browser_control', timestamp: new Date().toISOString(),
      eventId: crypto.randomUUID(), sessionId: browserSession.getSessionId(),
      generation: event.generation,
      actor: event.type === 'resume_requested' || event.type === 'cancelled' ? 'human' : 'system',
      runId: event.runId,
      event: event.type === 'waiting_for_human' ? 'waiting_for_human' : event.type === 'waiting_again' ? 'waiting_again' : event.type === 'resume_requested' ? 'resume_requested' : event.type === 'resuming' ? 'resuming' : event.type === 'replan_required' ? 'resumed' : event.type === 'cancelled' ? 'human_cancelled' : 'resume_failed',
      ...(event.type === 'waiting_for_human' || event.type === 'waiting_again' ? { reason: event.reason } : {}),
    });
  };
  const coordinator = new BrowserControlCoordinator(browserSession, {
    decisionSource: cli,
    onState: ui.onBrowserState,
    trace: browserTrace,
    audit: (event) => { void auditControl(event).catch(() => ui.onNotice('Browser audit could not be recorded.')); },
  });
  const targetReview = new TargetReviewCoordinator(browserDriver, log);
  const runtimeInputChannel = new InMemoryEphemeralRuntimeInputChannel(cli.ask);
  let authoringService: SkillAuthoringService | undefined;
  const askTargetDecision = async (presentation: TargetReviewPresentation): Promise<TargetReviewDecision> => {
    const answer = (await cli.ask(`\n${renderTargetReviewPresentation(presentation)}\nType "approve" to confirm this target, "reject" to reject it, "cancel" to stop authoring, or describe the correction in your own words: `)).trim();
    const normalized = answer.toLowerCase();
    if (normalized === 'approve' || normalized === 'reject' || normalized === 'cancel') return normalized;
    return answer ? { kind: 'correction', text: answer } : 'reject';
  };
  const executionService = new ToolExecutionService({
    registry, toolDeps, policy, thresholds, ask: cli.ask, log,
    control: {
      authorize: (tool, permit, signal) => {
        if (signal?.aborted) return { status: 'cancelled', reason: 'user_interrupted', content: 'The operation was cancelled before execution.' };
        if (!['navigate_to', 'click_element', 'fill_field'].includes(tool.name)) return { ok: true };
        if (!permit || !browserSession.authorize(permit)) return { status: 'stale', reason: 'browser_permit_invalid', content: 'The browser action is no longer valid. Reassess the page before continuing.' };
        return { ok: true };
      },
    },
    browser: { session: browserSession, driver: browserDriver, coordinator, targetReview, askTargetDecision,
      onTargetCorrection: async (request, correction) => {
        const candidate = authoringService?.store.get((request.source as any).candidateId ?? '');
        return candidate
          ? authoringService?.revise(candidate.candidateId, candidate.revision, correction, request.signal)
          : undefined;
      } },
    trace: browserTrace,
  });
  toolDeps.executionService = executionService;
  authoringService = new SkillAuthoringService({
    generator: new LlmSkillCandidateGenerator(llm),
    repository: new SkillRepository(),
    log,
    trace: browserTrace,
    runtimeInputChannel,
    validateDefinition: (definition, signal, context) => executeSkill(definition, {
      llm, registry, executionService, browserSession, runtimeInputChannel,
      source: { kind: 'authoring_validation', candidateId: context?.candidateId, candidateRevision: context?.revision },
      runId: `authoring-validation-${crypto.randomUUID()}`, signal,
    }),
  });
  toolDeps.authoringService = authoringService!;
  toolDeps.runtimeInputChannel = runtimeInputChannel;
  toolDeps.ask = cli.ask;

  // 6. Create Kernel (note: stores will be minimal/mock for web agent)
  const kernel = createKernel(
    {
      llm,
      registry,
      stores: { product: null as any, order: null as any }, // TODO: v0.7.1 doesn't use e-commerce stores
      log,
      ask: cli.ask,
      ui,
      sessionStore,
      maxRounds: config.maxRounds,
      budget: contextBudget(config.session),
      minKeepTurns: config.session.minKeepTurns,
      charsPerToken: config.session.charsPerToken,
      policy,
      thresholds,
      rejectStreak,
      trace,
      executionService,
      authoringService,
      browserSession,
      browserDriver,
      runtimeInputChannel,
      workspaceEnabled: config.workspace.enabled,
    },
    0, // sessionStartIndex
  );

  // 7. Start CLI dialogue loop
  await cli.start(kernel);
}

main().catch((err) => {
  console.error('Startup failed:', err instanceof Error ? err.message : String(err));
  if (err instanceof Error && err.stack) {
    console.error('');
    console.error('Stack trace:');
    console.error(err.stack);
  }
  process.exit(1);
});
