import { join } from 'node:path';
import { load as parseYaml } from 'js-yaml';
import { getBaseDir } from '../env/baseDir.js';
import { SkillRepository, assertSafeSkillName } from './repository.js';
import { validateSkillDefinition } from './schema.js';
import type { SkillDefinition } from './types.js';

/** Legacy injectable loader retained for focused parser tests. */
export async function loadSkillImpl(
  skillName: string,
  basePath: string,
  fsReadFile: (path: string, encoding: BufferEncoding) => Promise<string>,
): Promise<SkillDefinition> {
  assertSafeSkillName(skillName);
  const content = await fsReadFile(`${basePath}${skillName}.yaml`, 'utf-8');
  const skillDef = validateSkillDefinition(parseYaml(content));
  if (skillDef.name !== skillName) {
    throw new Error(`Skill name mismatch: file "${skillName}.yaml" declares name="${skillDef.name}"`);
  }
  return skillDef;
}

/** Loads only definitions committed to the verified repository index. */
export async function loadSkill(skillName: string, basePath = join(getBaseDir(), 'skills')): Promise<SkillDefinition> {
  return new SkillRepository(basePath).load(skillName);
}
