import { z } from 'zod';
import type { Tool } from './registry.js';
import type { SkillAuthoringService } from '../authoring/skillAuthoringService.js';

const AuthorSkillArgsSchema = z.object({
  goal: z.string().min(1, 'goal is required'),
  page_context: z.string().min(1).optional(),
});
type AuthorSkillArgs = z.infer<typeof AuthorSkillArgsSchema>;

/** Starts a session-scoped lifecycle from semantic input only. */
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
    const started = await authoring.start(deps.execution?.runId ?? `authoring-${Date.now()}`, { goal: args.goal, pageContext: args.page_context }, deps.execution?.signal);
    if (started.status !== 'candidate_ready' || !deps.ask) return { success: started.status !== 'failed', authoring: started };
    const candidate = started.candidate;
    const previewDecision = (await deps.ask(`\nSKILL AUTHORING — CANDIDATE READY\n${started.preview}\nType "approve" to validate, "reject" to decline, or "cancel" to stop authoring: `)).trim().toLowerCase();
    if (!['approve', 'reject', 'cancel'].includes(previewDecision)) return { success: false, error: 'Authoring decision must be approve, reject, or cancel.' };
    const preview = await authoring.decidePreview(candidate.candidateId, candidate.revision, previewDecision as 'approve' | 'reject' | 'cancel');
    if (preview.status !== 'validating') return { success: preview.status !== 'failed', authoring: preview };
    const validated = await authoring.validate(candidate.candidateId, candidate.revision, deps.execution?.signal);
    if (validated.status !== 'awaiting_save_approval') return { success: validated.status !== 'failed', authoring: validated };
    const saveDecision = (await deps.ask(`\nSKILL AUTHORING — VALIDATED\n${validated.preview}\nSAVE APPROVAL — WAITING FOR YOUR DECISION\nType "approve" to save, "reject" to decline, or "cancel" to stop authoring: `)).trim().toLowerCase();
    if (!['approve', 'reject', 'cancel'].includes(saveDecision)) return { success: false, error: 'Save decision must be approve, reject, or cancel.' };
    const saved = await authoring.decideSave(candidate.candidateId, candidate.revision, saveDecision as 'approve' | 'reject' | 'cancel');
    if (saved.status !== 'save_conflict' || !deps.ask) return { success: saved.status === 'saved', authoring: saved };
    const resolution = (await deps.ask(`\nSKILL NAME CONFLICT — WAITING FOR YOUR DECISION\nSkill "${saved.conflict.name}" already exists. Type "replace", "rename <name>", or "cancel": `)).trim();
    const normalized = resolution.toLowerCase();
    if (normalized === 'replace') {
      const resolved = await authoring.resolveSaveConflict(candidate.candidateId, candidate.revision, 'replace');
      return { success: resolved.status === 'saved', authoring: resolved };
    }
    if (normalized === 'cancel') {
      const resolved = await authoring.resolveSaveConflict(candidate.candidateId, candidate.revision, 'cancel');
      return { success: false, authoring: resolved };
    }
    const rename = /^rename\s+([a-z][a-z0-9-]{0,63})$/i.exec(resolution);
    if (!rename) return { success: false, error: 'Conflict decision must be replace, rename <name>, or cancel.' };
    const resolved = await authoring.resolveSaveConflict(candidate.candidateId, candidate.revision, 'rename', rename[1].toLowerCase());
    return { success: false, authoring: resolved };
  },
};
