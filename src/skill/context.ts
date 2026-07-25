/**
 * Skill execution context types (v0.7.0 CP5).
 *
 * Maintains mutable state during Skill execution loop:
 * - Conversational messages (OpenAI format)
 * - Execution history for auditing
 * - Current page snapshot
 * - Round counter
 */

import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { SkillDefinition, ExecutionStep } from './types.js';
import type { BrowserSnapshot } from '../platform/browser.js';

/**
 * Skill execution context (mutable state, updated each round).
 *
 * Follows the conversational loop pattern observed in claude-code/openclaw/OpenHarness:
 * - `messages`: standard OpenAI message array, appended each round
 * - `executionHistory`: operation log for auditing (NF-4.1)
 * - `currentPage`: latest page snapshot
 * - `roundCount`: current round number (starts at 1)
 */
export interface SkillExecutionContext {
  /** Skill definition (immutable). */
  skillDef: SkillDefinition;

  /** Conversational message history (standard OpenAI format, appended each round). */
  messages: ChatCompletionMessageParam[];

  /** Execution history for auditing and goal checking (NF-4.1). */
  executionHistory: ExecutionStep[];

  /** Current page snapshot (updated each round). */
  currentPage: BrowserSnapshot | null;

  /** Current round number (starts at 1). */
  roundCount: number;
}
