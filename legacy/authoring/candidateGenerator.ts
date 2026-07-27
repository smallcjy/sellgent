import type { LlmClient } from '../llm/client.js';

export type CandidateGeneration =
  | { kind: 'candidate'; raw: unknown }
  | { kind: 'needs_clarification'; question: string };

/** Produces an untrusted JSON candidate or a minimal safe clarification request. Deterministic validation decides eligibility. */
export interface SkillCandidateGenerator {
  generate(input: { goal: string; pageContext?: string; correction?: string }, signal?: AbortSignal): Promise<unknown | CandidateGeneration>;
}

/**
 * LLM adapter intentionally returns only parsed JSON. It never receives runtime values,
 * browser commands, locators, or persisted conversation history from this service.
 */
export class LlmSkillCandidateGenerator implements SkillCandidateGenerator {
  constructor(private readonly llm: LlmClient) {}

  async generate(input: { goal: string; pageContext?: string; correction?: string }, signal?: AbortSignal): Promise<unknown> {
    const response = await this.llm.chat([
      {
        role: 'system',
        content: 'Create one Skill definition as JSON only. If essential semantic information is missing, return exactly {"kind":"needs_clarification","question":"..."} with one minimal question. Otherwise use exactly name, goal, page_hints, and constraints. A Skill describes a goal, semantic page hints, and constraints; never include steps, workflows, actions, selectors, browser commands, scripts, credentials, OTPs, cookies, tokens, or runtime values.',
      },
      {
        role: 'user',
        content: JSON.stringify({ goal: input.goal, page_context: input.pageContext, correction: input.correction }),
      },
    ], [], { signal });
    if (!response.text) throw new Error('Candidate generation returned no JSON');
    try {
      return JSON.parse(response.text);
    } catch {
      throw new Error('Candidate generation returned invalid JSON');
    }
  }
}
