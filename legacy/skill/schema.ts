import { z } from 'zod';
import type { SkillDefinition } from './types.js';

const forbiddenKeys = new Set([
  'steps', 'workflow', 'state_machine', 'actions', 'commands', 'command', 'selector', 'css',
  'xpath', 'coordinates', 'script', 'history', 'parameters', 'expected_outcome',
  'value', 'token', 'cookie', 'password', 'otp', 'authorization',
]);

const safeSkillName = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, 'Skill name must use lowercase letters, digits, and hyphens');
const semanticText = z.string().trim().min(1, 'Text cannot be empty').refine(
  value => !/(?:\b(?:step|first|then|next)\b\s*\d*|第一步|\b1\.)/i.test(value),
  'Text must be a natural-language objective, not a step sequence',
);
const semanticHint = semanticText.refine(
  value => !/(?:\brole\s*=|\bcss\s*[=:]|\bxpath\s*[=:]|[.#][\w-]+\s*[>{[]|\bselector\b)/i.test(value),
  'Element hint must be semantic text, not a locator expression',
);
const runtimeInput = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'Runtime input name is invalid'),
  purpose: semanticText.refine(value => !/(password|passcode|otp|token|cookie|secret|authorization|private key)/i.test(value), 'Secret runtime inputs are not allowed'),
  sensitivity: z.enum(['ordinary', 'personal_or_business']),
}).strict();

export const SkillDefinitionSchema = z.object({
  name: safeSkillName,
  goal: semanticText,
  page_hints: z.object({
    url_pattern: z.string().trim().min(1, 'URL pattern cannot be empty'),
    key_elements: z.array(z.object({ description: semanticText, hint: semanticHint }).strict()).optional(),
  }).strict(),
  constraints: z.object({
    require_confirmation: z.array(semanticText).optional(),
    forbidden_actions: z.array(semanticText).optional(),
    runtime_inputs: z.array(runtimeInput).optional(),
  }).strict(),
}).strict();

function rejectForbiddenKeysDeep(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) rejectForbiddenKeysDeep(item);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (forbiddenKeys.has(key.toLowerCase())) throw new Error(`Forbidden Skill field: ${key}`);
    rejectForbiddenKeysDeep(child);
  }
}

function rejectExecutableSequences(value: unknown): void {
  if (!Array.isArray(value)) return;
  if (value.some(item => item && typeof item === 'object' && ('action' in item || 'command' in item))) {
    throw new Error('Executable action sequences are not allowed in Skills');
  }
  for (const item of value) rejectExecutableSequences(item);
}

export function validateSkillDefinition(raw: unknown): SkillDefinition {
  rejectForbiddenKeysDeep(raw);
  rejectExecutableSequences(raw);
  return SkillDefinitionSchema.parse(raw);
}
