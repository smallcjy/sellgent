/**
 * list_skills - List all available Skills with their names and goals
 *
 * Read operation that scans the skills directory and returns metadata
 * for all valid Skill definitions.
 */

import { z } from 'zod';
import { readdir } from 'fs/promises';
import { loadSkill } from '../skill/loader.js';
import type { Tool } from './registry.js';

const ListSkillsArgsSchema = z.object({});

type ListSkillsArgs = z.infer<typeof ListSkillsArgsSchema>;

/**
 * Internal implementation with injectable dependencies (for testing).
 */
export async function listSkillsImpl(
  basePath: string,
  fsReaddir: (path: string) => Promise<string[]>,
  skillLoader: (name: string, basePath: string) => Promise<{ name: string; goal: string }>
): Promise<string> {
  try {
    // 1. Read skills directory
    const files = await fsReaddir(basePath);

    // 2. Filter .yaml files
    const yamlFiles = files.filter(f => f.endsWith('.yaml'));

    if (yamlFiles.length === 0) {
      return 'No Skills available. The skills directory is empty.';
    }

    // 3. Load each Skill and extract name + goal
    const skillMetadata: Array<{ name: string; goal: string; error?: string }> = [];

    for (const file of yamlFiles) {
      const skillName = file.replace('.yaml', '');
      try {
        const skill = await skillLoader(skillName, basePath);
        skillMetadata.push({ name: skill.name, goal: skill.goal });
      } catch (err) {
        // Individual Skill load failure should not crash the entire listing
        skillMetadata.push({
          name: skillName,
          goal: '',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 4. Format output for LLM
    const lines = ['Available Skills:', ''];
    for (const skill of skillMetadata) {
      if (skill.error) {
        lines.push(`- ${skill.name} (failed to load: ${skill.error})`);
      } else {
        lines.push(`- ${skill.name}: ${skill.goal}`);
      }
    }

    return lines.join('\n');
  } catch (err) {
    // Skills directory doesn't exist or is inaccessible
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'No Skills available. The skills directory does not exist.';
    }
    throw err; // Unexpected errors should propagate
  }
}

export const listSkillsTool: Tool<ListSkillsArgs> = {
  name: 'list_skills',
  description:
    'List all available Skills with their names and goals. Use this when the user asks "what can you do", "what Skills are available", or similar questions.',
  kind: 'read',
  baseRisk: 'low',
  jsonSchema: {
    type: 'object',
    properties: {},
    required: [],
  },
  argsSchema: ListSkillsArgsSchema,

  async handler(args, stores) {
    return listSkillsImpl('skills/', readdir, loadSkill);
  },
};
