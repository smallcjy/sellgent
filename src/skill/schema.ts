/**
 * Skill definition Zod schema and validation (v0.7.0 CP1).
 *
 * Enforces structural correctness and critical semantic rules:
 * - goal must be a natural language objective, not a step sequence
 * - required fields are non-empty
 */

import { z } from 'zod';
import type { SkillDefinition } from './types.js';

/**
 * Zod schema for SkillDefinition.
 *
 * Validates structure and applies semantic rules:
 * - goal field rejects step-sequence patterns (e.g., "step 1", "第一步", "1.", "first,")
 */
export const SkillDefinitionSchema = z.object({
  name: z.string().min(1, 'Skill name cannot be empty'),

  goal: z
    .string()
    .min(1, 'Goal cannot be empty')
    .refine(
      (val) => !/(第一步|step\s+1|1\.|first,)/i.test(val),
      { message: 'goal must be a natural language objective, not step sequence' }
    ),

  page_hints: z.object({
    url_pattern: z.string().min(1, 'URL pattern cannot be empty'),
    key_elements: z
      .array(
        z.object({
          description: z.string().min(1, 'Element description cannot be empty'),
          hint: z.string().min(1, 'Element hint cannot be empty'),
        })
      )
      .optional(),
  }),

  constraints: z.object({
    require_confirmation: z.array(z.string()).optional(),
    forbidden_actions: z.array(z.string()).optional(),
  }),
});

/**
 * Validate raw data against SkillDefinition schema.
 *
 * @param raw - Unknown input (typically parsed YAML)
 * @returns Validated SkillDefinition
 * @throws ZodError if validation fails
 */
export function validateSkillDefinition(raw: unknown): SkillDefinition {
  return SkillDefinitionSchema.parse(raw);
}
