/**
 * Skill YAML loader with filesystem integration and schema validation (v0.7.0 CP2).
 *
 * Loads Skill definitions from YAML files and validates them against the schema.
 */

import { readFile } from 'fs/promises';
import { load as parseYaml } from 'js-yaml';
import { validateSkillDefinition } from './schema.js';
import type { SkillDefinition } from './types.js';

/**
 * Internal implementation with injectable fs dependency (for testing).
 */
export async function loadSkillImpl(
  skillName: string,
  basePath: string,
  fsReadFile: (path: string, encoding: BufferEncoding) => Promise<string>
): Promise<SkillDefinition> {
  const filePath = `${basePath}${skillName}.yaml`;

  // 1. 读取 YAML 文件（文件不存在 → 抛 ENOENT）
  const content = await fsReadFile(filePath, 'utf-8');

  // 2. 解析 YAML（语法错误 → 抛 YAMLException）
  const raw = parseYaml(content);

  // 3. Schema 校验（字段缺失 / 类型错误 → 抛 ZodError，NF-1.1）
  const skillDef = validateSkillDefinition(raw);

  // 4. 验证文件名与 name 字段匹配（一致性检查）
  if (skillDef.name !== skillName) {
    throw new Error(
      `Skill name mismatch: file "${skillName}.yaml" declares name="${skillDef.name}"`
    );
  }

  return skillDef;
}

/**
 * 从文件系统加载 Skill 定义（需求 §2.2）。
 *
 * @param skillName - Skill 名称（如 "test_form"）
 * @param basePath - Skill 目录基础路径（默认 "skills/"）
 * @returns 校验通过的 SkillDefinition
 * @throws Error 当文件不存在 / YAML 解析失败 / schema 校验失败时（NF-1.1 fail-fast）
 */
export async function loadSkill(
  skillName: string,
  basePath = 'skills/'
): Promise<SkillDefinition> {
  return loadSkillImpl(skillName, basePath, readFile);
}
