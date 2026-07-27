import { z } from 'zod';
import type { Tool } from './registry.js';
import type { AuthoringOutcome, SkillAuthoringService } from '../authoring/skillAuthoringService.js';

const AuthorSkillArgsSchema = z.object({
  goal: z.string().min(1, 'goal is required'),
  page_context: z.string().min(1).optional(),
});
type AuthorSkillArgs = z.infer<typeof AuthorSkillArgsSchema>;

/** Starts or resumes a session-scoped lifecycle from semantic input only. */
export const authorSkillTool: Tool<AuthorSkillArgs> = {
  name: 'author_skill',
  description: 'Start authoring one reusable Skill from a natural-language goal and optional semantic page context. Never provide YAML, selectors, browser commands, or fixed steps.',
  kind: 'read', baseRisk: 'low',
  jsonSchema: { type: 'object', properties: {
    goal: { type: 'string', description: 'The user goal in natural language.' },
    page_context: { type: 'string', description: 'Optional semantic page description, not selectors or commands.' },
  }, required: ['goal'], additionalProperties: false },
  argsSchema: AuthorSkillArgsSchema,
  async handler(args, deps) {
    const authoring = deps.authoringService as SkillAuthoringService | undefined;
    if (!authoring) return { success: false, error: 'Skill authoring is unavailable for this session.' };
    if (!deps.ask) return { success: false, error: 'Skill authoring requires an interactive decision channel.' };
    const authoringId = deps.execution?.runId ?? `authoring-${Date.now()}`;
    const started = await authoring.start(authoringId, { goal: args.goal, pageContext: args.page_context }, deps.execution?.signal);
    const outcome = await driveAuthoring(authoring, authoringId, started, deps.ask, deps.execution?.signal);
    return { success: outcome.status !== 'failed', authoring: outcome };
  },
};

async function driveAuthoring(
  authoring: SkillAuthoringService,
  authoringId: string,
  initial: AuthoringOutcome,
  ask: (prompt: string) => Promise<string>,
  signal?: AbortSignal,
): Promise<AuthoringOutcome> {
  let outcome = initial;
  while (true) {
    if (outcome.status === 'clarifying') {
      const answer = await ask(`\nSKILL AUTHORING — CLARIFYING\n${outcome.message}\nType "cancel" to stop authoring, or answer in your own words: `);
      if (answer.trim().toLowerCase() === 'cancel') {
        const candidate = authoring.store.getByAuthoringId(authoringId);
        return candidate ? authoring.cancel(candidate.candidateId, candidate.revision) : { status: 'not_saved', reason: 'cancelled' };
      }
      outcome = await authoring.clarify(authoringId, answer, signal);
      continue;
    }
    if (outcome.status === 'candidate_ready') {
      const decision = (await ask(`\nSKILL AUTHORING — CANDIDATE READY\n${outcome.preview}\nType "approve" to validate, "reject" to decline, "cancel" to stop authoring, or describe a correction: `)).trim();
      const normalized = decision.toLowerCase();
      if (normalized === 'approve' || normalized === 'reject' || normalized === 'cancel') {
        const preview = await authoring.decidePreview(outcome.candidate.candidateId, outcome.candidate.revision, normalized);
        if (preview.status !== 'validating') return preview;
        outcome = await authoring.validate(outcome.candidate.candidateId, outcome.candidate.revision, signal);
        if (outcome.status === 'not_saved' && outcome.reason === 'validation_failed') return outcome;
        continue;
      }
      outcome = await authoring.revise(outcome.candidate.candidateId, outcome.candidate.revision, decision, signal);
      continue;
    }
    if (outcome.status === 'awaiting_save_approval') {
      const decision = (await ask(`\nSKILL AUTHORING — VALIDATED\n${outcome.preview}\nSAVE APPROVAL — WAITING FOR YOUR DECISION\nType "approve" to save, "reject" to decline, or "cancel" to stop authoring: `)).trim().toLowerCase();
      if (!['approve', 'reject', 'cancel'].includes(decision)) return { status: 'failed', phase: 'persistence', reason: 'Save decision must be approve, reject, or cancel.' };
      outcome = await authoring.decideSave(outcome.candidate.candidateId, outcome.candidate.revision, decision as 'approve' | 'reject' | 'cancel');
      continue;
    }
    if (outcome.status === 'save_conflict') {
      const resolution = (await ask(`\nSKILL NAME CONFLICT — WAITING FOR YOUR DECISION\nSkill "${outcome.conflict.name}" already exists. Type "replace", "rename <name>", or "cancel": `)).trim();
      const normalized = resolution.toLowerCase();
      if (normalized === 'replace' || normalized === 'cancel') {
        outcome = await authoring.resolveSaveConflict(outcome.candidate.candidateId, outcome.candidate.revision, normalized);
      } else {
        const rename = /^rename\s+([a-z][a-z0-9-]{0,63})$/i.exec(resolution);
        if (!rename) return { status: 'failed', phase: 'persistence', reason: 'Conflict decision must be replace, rename <name>, or cancel.' };
        outcome = await authoring.resolveSaveConflict(outcome.candidate.candidateId, outcome.candidate.revision, 'rename', rename[1].toLowerCase());
      }
      continue;
    }
    return outcome;
  }
}
