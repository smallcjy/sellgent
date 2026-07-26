import { z } from 'zod';
import { SkillRepository } from '../skill/repository.js';
import type { Tool } from './registry.js';

const ListSkillsArgsSchema = z.object({});
type ListSkillsArgs = z.infer<typeof ListSkillsArgsSchema>;

/** Formats metadata already admitted through the verified repository index. */
export async function listSkillsImpl(
  repository: Pick<SkillRepository, 'list'>,
): Promise<string> {
  const skills = await repository.list();
  if (skills.length === 0) return 'No Skills available. The verified skills directory is empty.';
  return ['Available Skills:', '', ...skills.map(skill => `- ${skill.name}: ${skill.goal}`)].join('\n');
}

export const listSkillsTool: Tool<ListSkillsArgs> = {
  name: 'list_skills',
  description: 'List all available verified Skills with their names and goals.',
  kind: 'read',
  baseRisk: 'low',
  jsonSchema: { type: 'object', properties: {}, required: [] },
  argsSchema: ListSkillsArgsSchema,
  async handler() {
    return listSkillsImpl(new SkillRepository());
  },
};
