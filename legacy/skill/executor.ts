import type { ToolRegistry } from '../tools/registry.js';
import type { LlmClient } from '../llm/client.js';
import type { ToolExecutionService, ToolExecutionResult } from '../tools/executionService.js';
import type { SkillDefinition, SkillResult } from './types.js';
import type { SkillExecutionContext } from './context.js';
import type { BrowserSessionManager } from '../browser/browserSessionManager.js';
import { randomUUID } from 'node:crypto';
import { digestInstruction } from '../trace/redact.js';
import type { EphemeralRuntimeInputChannel } from '../authoring/ephemeralRuntimeInputChannel.js';

export interface ExecuteSkillDeps {
  llm: LlmClient;
  registry: ToolRegistry;
  executionService: ToolExecutionService;
  browserSession: BrowserSessionManager;
  runId: string;
  signal?: AbortSignal;
  runtimeInputChannel?: EphemeralRuntimeInputChannel;
  source?: { kind: 'skill' | 'authoring_validation'; candidateId?: string; candidateRevision?: number };
}

/** Dynamic Skill loop over the same managed browser capability as conversation tools. */
export async function executeSkill(
  skillDef: SkillDefinition,
  deps: ExecuteSkillDeps,
  options: { maxRounds?: number } = {},
): Promise<SkillResult> {
  const maxRounds = options.maxRounds ?? 20;
  try {
    throwIfAborted(deps.signal);
    const initial = await observe(deps);
    if (!matchesUrlPattern(initial.url, skillDef.page_hints.url_pattern)) {
      return { success: false, reason: 'error', rounds: 0, history: [], error: `Current page URL does not match skill pattern: ${skillDef.page_hints.url_pattern}` };
    }
    const context: SkillExecutionContext = { skillDef, messages: [], executionHistory: [], currentPage: initial as any, roundCount: 0 };
    while (context.roundCount < maxRounds) {
      throwIfAborted(deps.signal);
      context.roundCount++;
      context.currentPage = (await observe(deps)) as any;
      const decision = await decide(context, deps.llm, deps.registry);
      throwIfAborted(deps.signal);
      if (decision.toolName === 'execute_skill') {
        return failed(context, 'Nested execute_skill calls are not allowed');
      }
      if (isForbiddenAction(skillDef, decision.toolName)) {
        return failed(context, `Skill constraint forbids action: ${decision.toolName}`, 'failed');
      }
      const runtimeArgs = await resolveRuntimeInput(decision, skillDef, deps.runtimeInputChannel, deps.signal);
      const result = await deps.executionService.execute({
        actionId: randomUUID(),
        runId: deps.runId,
        source: { kind: deps.source?.kind ?? 'skill', goalDigest: digestInstruction(skillDef.goal), ...(deps.source?.candidateId ? { candidateId: deps.source.candidateId } : {}), ...(deps.source?.candidateRevision !== undefined ? { candidateRevision: deps.source.candidateRevision } : {}) },
        rawInstructionDigest: digestInstruction(skillDef.goal),
        toolCallId: `skill-${context.roundCount}`,
        toolName: decision.toolName,
        rawArguments: runtimeArgs,
        signal: deps.signal,
      });
      context.executionHistory.push({ round: context.roundCount, pageUrl: (context.currentPage as any).url, decision, result: historyResult(result), timestamp: Date.now() });
      if (result.status === 'authoring_corrected') return corrected(context, result.authoring);
      if (result.status === 'replan_required') {
        context.currentPage = result.freshObservation as any;
        continue;
      }
      // A governed action is complete only when the execution service exposes
      // externally verified success. Handler success remains an attempt fact.
      if (result.status === 'recovery_required') return failed(context, result.content, 'recovery_required');
      if (result.status === 'unknown') return failed(context, result.content, 'unknown');
      if (result.status !== 'executed') return failed(context, result.content, 'failed');
      context.currentPage = (await observe(deps)) as any;
      // Goal checks are optional planning signals only. They cannot promote an
      // ungoverned handler completion into a governed action success.
      if (result.governedOutcome?.status === 'success') {
        await checkGoal(context, deps.llm, deps.signal);
        return { success: true, reason: 'goal_achieved', rounds: context.roundCount, history: context.executionHistory };
      }
      if (!result.governedOutcome && await checkGoal(context, deps.llm, deps.signal)) {
        return { success: true, reason: 'goal_achieved', rounds: context.roundCount, history: context.executionHistory };
      }
    }
    return { success: false, reason: 'target_not_achieved', rounds: context.roundCount, history: context.executionHistory, error: 'Skill goal was not achieved before the round limit.' };
  } catch (error) {
    return { success: false, reason: 'error', rounds: 0, history: [], error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

function historyResult(result: ToolExecutionResult): { success: boolean; error?: string } {
  return result.status === 'executed'
    ? { success: true }
    : { success: false, error: result.content };
}

async function observe(deps: ExecuteSkillDeps) {
  await deps.browserSession.ensureReady(deps.signal);
  deps.browserSession.activateAgent();
  const permit = deps.browserSession.issueAgentActionPermit();
  const page = await deps.browserSession.observe(permit, deps.signal);
  if (!page.complete) throw new Error('Browser observation was incomplete');
  return { origin: page.origin ?? page.url, refs: { ...page.refs }, url: page.url };
}

async function decide(context: SkillExecutionContext, llm: LlmClient, registry: ToolRegistry): Promise<{ toolName: string; args: any; reasoning?: string }> {
  const pageHints = context.skillDef.page_hints.key_elements?.map(element => `- ${element.description}: ${element.hint}`).join('\n') ?? 'None declared.';
  const constraints = [
    `Forbidden actions: ${context.skillDef.constraints.forbidden_actions?.join(', ') || 'None declared.'}`,
    `Actions requiring extra confirmation: ${context.skillDef.constraints.require_confirmation?.join(', ') || 'None declared.'}`,
    `Runtime input placeholders (names only; values are unavailable to you): ${context.skillDef.constraints.runtime_inputs?.map(input => `${input.name} (${input.purpose}; ${input.sensitivity})`).join(', ') || 'None declared.'}`,
  ].join('\n');
  const response = await llm.chat([
    { role: 'system', content: `You are a web automation agent executing a Skill. Choose one next high-level semantic action; never use selectors, browser commands, scripts, or fixed steps.\nGoal: ${context.skillDef.goal}\nCurrent page URL: ${(context.currentPage as any)?.url ?? 'unknown'}\nCurrent page semantic references: ${JSON.stringify((context.currentPage as any)?.refs ?? {})}\nSemantic page hints:\n${pageHints}\nConstraints:\n${constraints}` },
    { role: 'user', content: `Round ${context.roundCount}: What is the next action to achieve the goal?` },
  ], registry.toOpenAITools());
  const call = response.toolCalls?.[0];
  if (!call) throw new Error('LLM did not return tool call');
  return { toolName: call.name, args: JSON.parse(call.rawArguments), reasoning: response.text ?? undefined };
}

async function checkGoal(context: SkillExecutionContext, llm: LlmClient, signal?: AbortSignal): Promise<boolean> {
  throwIfAborted(signal);
  const page = context.currentPage as { url?: string; refs?: unknown } | undefined;
  const response = await llm.chat([
    { role: 'system', content: 'You are checking whether a Skill goal has been achieved. Answer YES only when the current page observation directly supports it.' },
    { role: 'user', content: `Goal: ${context.skillDef.goal}\nCurrent page URL: ${page?.url ?? 'unknown'}\nCurrent page references: ${JSON.stringify(page?.refs ?? {})}\nAnswer YES or NO.` },
  ], []);
  throwIfAborted(signal);
  return response.text?.trim().toUpperCase() === 'YES';
}

async function resolveRuntimeInput(
  decision: { toolName: string; args: any },
  skillDef: SkillDefinition,
  channel: EphemeralRuntimeInputChannel | undefined,
  signal?: AbortSignal,
): Promise<any> {
  const requested = decision.args?.runtime_input_name;
  if (requested === undefined) return decision.args;
  if (decision.toolName !== 'fill_field' || typeof requested !== 'string' || !channel) {
    throw new Error('Runtime input request is unavailable');
  }
  const spec = skillDef.constraints.runtime_inputs?.find(input => input.name === requested);
  if (!spec) throw new Error('Runtime input was not declared by this Skill');
  const ref = await channel.request(spec, signal);
  const { runtime_input_name: _ignored, ...args } = decision.args;
  return { ...args, runtime_input: ref };
}

function isForbiddenAction(skillDef: SkillDefinition, toolName: string): boolean {
  return skillDef.constraints.forbidden_actions?.some(action => action === toolName) ?? false;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Skill execution was cancelled');
}

function failed(context: SkillExecutionContext, error: string, reason: 'failed' | 'target_not_achieved' | 'error' | 'unknown' | 'recovery_required' = 'error'): SkillResult {
  return { success: false, reason, rounds: context.roundCount, history: context.executionHistory, error };
}

function corrected(context: SkillExecutionContext, outcome: import('../authoring/skillAuthoringService.js').AuthoringOutcome): SkillResult {
  if (outcome.status === 'candidate_ready') {
    return { success: false, reason: 'target_not_achieved', rounds: context.roundCount, history: context.executionHistory,
      error: 'The target was corrected. The original action was not executed.',
      authoring: { status: 'candidate_ready', candidateId: outcome.candidate.candidateId, revision: outcome.candidate.revision, preview: outcome.preview } };
  }
  if (outcome.status === 'clarifying') {
    return { success: false, reason: 'target_not_achieved', rounds: context.roundCount, history: context.executionHistory,
      error: 'The target correction needs clarification. The original action was not executed.', authoring: { status: 'clarifying', message: outcome.message } };
  }
  return { success: false, reason: 'failed', rounds: context.roundCount, history: context.executionHistory,
    error: 'The target correction could not produce a revised candidate.', authoring: { status: 'failed', reason: outcome.status === 'failed' ? outcome.reason : 'revision_unavailable' } };
}

function matchesUrlPattern(url: string, pattern: string): boolean {
  return new RegExp(`^${pattern.replace(/\*/g, '.*')}$`).test(url);
}
