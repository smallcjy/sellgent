/**
 * Skill execution engine (v0.7.0 CP6).
 *
 * Core dynamic decision loop: sense → decide → execute → check.
 *
 * Design principles:
 * - LLM decides high-level actions, deterministic code executes them (principle 2)
 * - Goal-driven iteration, not fixed step sequences (principle 6)
 * - Fail-fast on errors, explicit termination reasons (principle 1)
 */

import type { LlmClient } from '../llm/client.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { SkillDefinition, SkillResult, ExecutionStep } from './types.js';
import type { SkillExecutionContext } from './context.js';
import type { BrowserSnapshot } from '../platform/browser.js';
import { browserExec } from '../platform/browserExec.js';

export interface ExecuteSkillDeps {
  llm: LlmClient;
  registry: ToolRegistry;
  /** Optional browserExec override for testing (defaults to real browserExec). */
  browserExec?: typeof browserExec;
}

/**
 * Execute Skill (§2.0~§2.3).
 *
 * Dynamic decision loop: sense (capturePageSnapshot) → decide (llmDecide) → execute (executeTool) → check (llmCheckGoal).
 *
 * @param skillDef - Skill definition
 * @param deps - Dependencies (LLM client + tool registry)
 * @param options - Optional config (maxRounds default 20)
 * @returns SkillResult (success / reason / rounds / history)
 */
export async function executeSkill(
  skillDef: SkillDefinition,
  deps: ExecuteSkillDeps,
  options: { maxRounds?: number } = {},
): Promise<SkillResult> {
  const maxRounds = options.maxRounds ?? 20;
  const browserExecFn = deps.browserExec ?? browserExec;

  // Pre-check: URL match (acceptance #2)
  const currentSnapshot = await capturePageSnapshot(browserExecFn);
  if (!matchesUrlPattern(currentSnapshot.url, skillDef.page_hints.url_pattern)) {
    return {
      success: false,
      reason: 'error',
      rounds: 0,
      history: [],
      error: `Current page URL does not match skill pattern: ${skillDef.page_hints.url_pattern}`,
    };
  }

  // Initialize context
  const context: SkillExecutionContext = {
    skillDef,
    messages: [],
    executionHistory: [],
    currentPage: currentSnapshot as any,
    roundCount: 0,
  };

  // Decision loop
  while (context.roundCount < maxRounds) {
    context.roundCount++;

    try {
      // ① Sense: update page state
      context.currentPage = (await capturePageSnapshot(browserExecFn)) as any;

      // ② Decide: LLM decides next tool call
      const decision = await llmDecide(context, deps.llm, deps.registry);

      // ③ Execute: invoke tool
      const result = await executeTool(decision.toolName, decision.args, deps);

      // Record history (NF-4.1 / acceptance #7)
      context.executionHistory.push({
        round: context.roundCount,
        pageUrl: (context.currentPage as any).url || context.currentPage?.origin || '',
        decision: {
          toolName: decision.toolName,
          args: decision.args,
          reasoning: decision.reasoning,
        },
        result,
        timestamp: Date.now(),
      });

      // Tool execution failed → terminate (acceptance #5)
      if (!result.success) {
        return {
          success: false,
          reason: 'error',
          rounds: context.roundCount,
          history: context.executionHistory,
          error: result.error || 'Tool execution failed',
        };
      }

      // ④ Check: goal achieved? (acceptance #4)
      const goalAchieved = await llmCheckGoal(context, deps.llm);
      if (goalAchieved) {
        return {
          success: true,
          reason: 'goal_achieved',
          rounds: context.roundCount,
          history: context.executionHistory,
        };
      }
    } catch (error: any) {
      // LLM call failed / browserExec failed → terminate (NF-2.1 / NF-2.2)
      return {
        success: false,
        reason: 'error',
        rounds: context.roundCount,
        history: context.executionHistory,
        error: error.message || 'Unknown error',
      };
    }
  }

  // Reached loop limit (acceptance #6)
  return {
    success: false,
    reason: 'max_rounds',
    rounds: context.roundCount,
    history: context.executionHistory,
  };
}

/** Helper: capture page snapshot (§4.5). */
async function capturePageSnapshot(
  browserExecFn: typeof browserExec,
): Promise<BrowserSnapshot & { url: string }> {
  const result = await browserExecFn('snapshot', []);
  if (!result.success || !result.data) {
    throw new Error('Failed to capture page snapshot'); // NF-2.2
  }
  // Extract url from origin (BrowserSnapshot only has origin, not full url)
  return { ...result.data, url: result.data.origin } as BrowserSnapshot & { url: string };
}

/** Helper: LLM decides next tool call (§4.2). */
async function llmDecide(
  context: SkillExecutionContext,
  llm: LlmClient,
  registry: ToolRegistry,
): Promise<{ toolName: string; args: any; reasoning?: string }> {
  const systemPrompt = buildSystemPrompt(context, registry);

  // Construct messages (conversational loop)
  const messages: any[] = [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: `Round ${context.roundCount}: What is the next action to achieve the goal?`,
    },
  ];

  // Call LLM (tool_choice: 'required' would enforce tool call, but client uses 'auto')
  const response = await llm.chat(messages, registry.toOpenAITools());

  // Extract tool call
  const toolCall = response.toolCalls?.[0];
  if (!toolCall) {
    throw new Error('LLM did not return tool call');
  }

  // Update messages (conversation history)
  context.messages.push(
    { role: 'user', content: `Round ${context.roundCount}` },
    response.raw,
  );

  return {
    toolName: toolCall.name,
    args: JSON.parse(toolCall.rawArguments),
    reasoning: response.text || undefined,
  };
}

/** Helper: LLM checks if goal is achieved (§4.2, self-owned). */
async function llmCheckGoal(context: SkillExecutionContext, llm: LlmClient): Promise<boolean> {
  const checkPrompt = `
Goal: ${context.skillDef.goal}

Current page URL: ${(context.currentPage as any)?.url || context.currentPage?.origin || 'unknown'}
Recent operations: ${context.executionHistory
    .slice(-3)
    .map((s) => `${s.decision.toolName}(${JSON.stringify(s.decision.args)})`)
    .join(', ')}

Based on the current page state and operation history, has the goal been achieved?
Answer YES or NO with a brief reason.
  `.trim();

  const response = await llm.chat(
    [
      { role: 'system', content: 'You are checking if a goal has been achieved.' },
      { role: 'user', content: checkPrompt },
    ],
    [],
  );

  // Simple judgment: response contains "YES" → goal achieved
  return response.text?.toUpperCase().includes('YES') || false;
}

/** Helper: execute tool (§4.2). */
async function executeTool(
  toolName: string,
  args: any,
  deps: ExecuteSkillDeps,
): Promise<{ success: boolean; error?: string; [key: string]: any }> {
  const tool = deps.registry.get(toolName);
  if (!tool) {
    return { success: false, error: `Tool not found: ${toolName}` };
  }

  try {
    // Call tool handler (pass through full deps from executor)
    const result = await tool.handler(args, {
      product: null as any,
      order: null as any,
      llm: deps.llm,
      registry: deps.registry,
    });
    return result as any;
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

/** Helper: build system prompt (§4.2). */
function buildSystemPrompt(context: SkillExecutionContext, registry: ToolRegistry): string {
  return `
You are a web automation agent executing a Skill.

Goal: ${context.skillDef.goal}

Current page: ${(context.currentPage as any)?.url || context.currentPage?.origin || 'unknown'}

Available elements (hints):
${context.skillDef.page_hints.key_elements?.map((e) => `- ${e.description}: ${e.hint}`).join('\n') || 'None'}

Recent operations:
${context.executionHistory
  .slice(-5)
  .map((s) => `Round ${s.round}: ${s.decision.toolName} → ${s.result.success ? 'success' : 'failed'}`)
  .join('\n') || 'None'}

Your task: Decide the next action to achieve the goal. Use the provided tools to interact with the page.
  `.trim();
}

/** Helper: URL pattern matching (supports * wildcard, §2.2). */
function matchesUrlPattern(url: string, pattern: string): boolean {
  const regexPattern = pattern.replace(/\*/g, '.*'); // * → .*
  return new RegExp(`^${regexPattern}$`).test(url);
}
