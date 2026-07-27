import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fillFieldTool } from './fillField.js';

test('should reject CSS selector in element_description', async () => {
  const result = await fillFieldTool.handler(
    { element_description: '#submit', value: '10' },
    { product: null as any, order: null as any, llm: null as any, registry: null as any }
  ) as { success: boolean; error?: string };

  assert.equal(result.success, false);
  assert.ok(result.error);
  assert.match(result.error, /natural language/i);
});

test('should reject empty value', async () => {
  await assert.rejects(
    async () => {
      fillFieldTool.argsSchema.parse({ element_description: 'price input', value: '' });
    },
    /value is required/
  );
});
