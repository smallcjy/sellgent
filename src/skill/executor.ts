import type { LlmClient } from '../llm/client.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { SkillDefinition, SkillResult } from './types.js';
import type { SkillExecutionContext } from './context.js';
import type { BrowserDriver, BrowserCommandContext } from '../platform/browserDriver.js';

export interface ExecuteSkillDeps {
  llm: LlmClient;
  registry: ToolRegistry;
  browser: BrowserDriver;
  browserContext: BrowserCommandContext;
}

/** Dynamic Skill loop over the same managed browser capability as conversation tools. */
export async function executeSkill(
  skillDef: SkillDefinition,
  deps: ExecuteSkillDeps,
  options: { maxRounds?: number } = {},
): Promise<SkillResult> {
  const maxRounds = options.maxRounds ?? 20;
  try {
    const initial = await observe(deps);
    if (!matchesUrlPattern(initial.url, skillDef.page_hints.url_pattern)) {
      return { success: false, reason: 'error', rounds: 0, history: [], error: `Current page URL does not match skill pattern: ${skillDef.page_hints.url_pattern}` };
    }
    const context: SkillExecutionContext = { skillDef, messages: [], executionHistory: [], currentPage: initial as any, roundCount: 0 };
    while (context.roundCount < maxRounds) {
      context.roundCount++;
      context.currentPage = (await observe(deps)) as any;
      const decision = await decide(context, deps.llm, deps.registry);
      const tool = deps.registry.get(decision.toolName);
      if (!tool) return failed(context, `Tool not found: ${decision.toolName}`);
      const result = await tool.handler(decision.args, { product: null as any, order: null as any, llm: deps.llm, registry: deps.registry, browser: deps.browser, browserContext: deps.browserContext }) as { success?: boolean; error?: string };
      context.executionHistory.push({ round: context.roundCount, pageUrl: initial.url, decision, result: result as { success: boolean; error?: string }, timestamp: Date.now() });
      if (!result.success) return failed(context, result.error ?? 'Tool execution failed');
      if (await checkGoal(context, deps.llm)) return { success: true, reason: 'goal_achieved', rounds: context.roundCount, history: context.executionHistory };
    }
    return { success: false, reason: 'max_rounds', rounds: context.roundCount, history: context.executionHistory };
  } catch (error) {
    return { success: false, reason: 'error', rounds: 0, history: [], error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

async function observe(deps: ExecuteSkillDeps) {
  const page = await deps.browser.observe(deps.browserContext);
  if (!page.complete) throw new Error('Browser observation was incomplete');
  return { origin: page.origin ?? page.url, refs: { ...page.refs }, url: page.url };
}

async function decide(context: SkillExecutionContext, llm: LlmClient, registry: ToolRegistry): Promise<{ toolName: string; args: any; reasoning?: string }> {
  const response = await llm.chat([
    { role: 'system', content: `You are a web automation agent executing a Skill.\nGoal: ${context.skillDef.goal}\nCurrent page: ${(context.currentPage as any)?.url ?? 'unknown'}` },
    { role: 'user', content: `Round ${context.roundCount}: What is the next action to achieve the goal?` },
  ], registry.toOpenAITools());
  const call = response.toolCalls?.[0];
  if (!call) throw new Error('LLM did not return tool call');
  return { toolName: call.name, args: JSON.parse(call.rawArguments), reasoning: response.text ?? undefined };
}

async function checkGoal(context: SkillExecutionContext, llm: LlmClient): Promise<boolean> {
  const response = await llm.chat([{ role: 'system', content: 'You are checking if a goal has been achieved.' }, { role: 'user', content: `Goal: ${context.skillDef.goal}\nAnswer YES or NO.` }], []);
  return response.text?.toUpperCase().includes('YES') ?? false;
}

function failed(context: SkillExecutionContext, error: string): SkillResult {
  return { success: false, reason: 'error', rounds: context.roundCount, history: context.executionHistory, error };
}

function matchesUrlPattern(url: string, pattern: string): boolean {
  return new RegExp(`^${pattern.replace(/\*/g, '.*')}$`).test(url);
}
