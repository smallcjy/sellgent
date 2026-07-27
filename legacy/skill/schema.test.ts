import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ZodError } from 'zod';
import { validateSkillDefinition } from './schema.js';

const valid = () => ({
  name: 'submit-form', goal: 'Submit the completed form',
  page_hints: { url_pattern: 'https://example.test/*', key_elements: [{ description: 'submission control', hint: 'the button labeled Submit' }] },
  constraints: { runtime_inputs: [{ name: 'customer_name', purpose: 'identify the customer for this submission', sensitivity: 'personal_or_business' as const }] },
});

test('Skill definition rejects unknown and deeply forbidden fields', () => {
  assert.throws(() => validateSkillDefinition({ ...valid(), unknown: true }), ZodError);
  assert.throws(() => validateSkillDefinition({ ...valid(), page_hints: { ...valid().page_hints, nested: { actions: [{ action: 'click' }] } } }), /Forbidden Skill field: actions/);
  assert.throws(() => validateSkillDefinition({ ...valid(), constraints: { selector: '#submit' } }), /Forbidden Skill field: selector/);
});

test('Skill definition rejects locator hints and sequence semantics', () => {
  const locator = valid();
  locator.page_hints.key_elements![0].hint = 'role=button, name=Submit';
  assert.throws(() => validateSkillDefinition(locator), ZodError);
  assert.throws(() => validateSkillDefinition({ ...valid(), goal: 'Step 1: submit the form' }), ZodError);
  assert.throws(() => validateSkillDefinition({ ...valid(), constraints: { require_confirmation: [{ command: 'click' }] } }), /Forbidden Skill field: command/);
});
