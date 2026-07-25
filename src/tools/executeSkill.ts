/**
 * execute_skill - Execute a predefined Skill by name
 *
 * Wraps v0.7.0 Skill executor as a conversational tool.
 * Allows LLM to invoke Skills during dialogue.
 */

import { z } from 'zod';
import type { Tool } from './registry.js';
import { loadSkill } from '../skill/loader.js';
import { executeSkill } from '../skill/executor.js';

const ExecuteSkillArgsSchema = z.object({
  skill_name: z.string().min(1, 'skill_name is required'),
  context: z.record(z.any()).optional(),
});

type ExecuteSkillArgs = z.infer<typeof ExecuteSkillArgsSchema>;

export const executeSkillTool: Tool<ExecuteSkillArgs> = {
  name: 'execute_skill',
  description: 'Execute a predefined Skill by name. Skills are goal-oriented workflows defined in YAML.',
  kind: 'read',
  baseRisk: 'low',
  jsonSchema: {
    type: 'object',
    properties: {
      skill_name: {
        type: 'string',
        description: 'Name of the Skill to execute (e.g., "test_form")',
      },
      context: {
        type: 'object',
        description: 'Optional context data for the Skill (reserved for future use)',
      },
    },
    required: ['skill_name'],
  },
  argsSchema: ExecuteSkillArgsSchema,

  async handler(args, deps) {
    // 1. Load Skill definition
    let skillDef;
    try {
      skillDef = await loadSkill(args.skill_name);
    } catch (error: any) {
      // Skill file not found or invalid
      if (error.code === 'ENOENT') {
        return {
          success: false,
          error: `Skill not found: ${args.skill_name}`,
        };
      }
      return {
        success: false,
        error: `Failed to load Skill: ${error.message}`,
      };
    }

    // 2. Execute Skill (call v0.7.0 executor)
    const result = await executeSkill(skillDef, {
      llm: deps.llm,
      registry: deps.registry,
      executionService: requireExecutionService(deps),
      browser: requireBrowser(deps),
      browserContext: requireContext(deps),
      runId: `skill-${args.skill_name}`,
    });

    // 3. Translate result to text
    if (result.success) {
      return {
        success: true,
        message: `Skill "${args.skill_name}" completed successfully in ${result.rounds} rounds.`,
        rounds: result.rounds,
      };
    } else {
      return {
        success: false,
        error: `Skill "${args.skill_name}" failed (${result.reason}): ${result.error || 'Unknown error'}`,
        rounds: result.rounds,
      };
    }
  },
};

function requireExecutionService(deps: { executionService?: import('./executionService.js').ToolExecutionService }): import('./executionService.js').ToolExecutionService {
  if (!deps.executionService) throw new Error('Tool execution service is unavailable');
  return deps.executionService;
}

function requireBrowser(deps: { browser?: unknown }): import('../platform/browserDriver.js').BrowserDriver {
  if (!deps.browser) throw new Error('Managed browser session is unavailable');
  return deps.browser as import('../platform/browserDriver.js').BrowserDriver;
}

function requireContext(deps: { browserContext?: import('../platform/browserDriver.js').BrowserCommandContext }): import('../platform/browserDriver.js').BrowserCommandContext {
  if (!deps.browserContext) throw new Error('Managed browser command context is unavailable');
  return deps.browserContext;
}
