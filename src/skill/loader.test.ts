/**
 * Unit tests for Skill loader (v0.7.0 CP2).
 *
 * Uses node:test with injected fs.readFile stubs to test:
 * - Successful loading of valid Skill YAML
 * - Schema validation failures (missing fields, invalid goal)
 * - File system errors (ENOENT)
 * - Name consistency checks
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadSkillImpl } from './loader.js';
import { ZodError } from 'zod';

test('should load valid skill definition', async () => {
  const validYaml = `
name: test_form
goal: Submit the product form with provided data
page_hints:
  url_pattern: https://example.com/products/*
  key_elements:
    - description: Submit button
      hint: role=button, text contains 'Submit'
constraints:
  require_confirmation:
    - click_submit
  forbidden_actions:
    - navigate_away
`;

  // Stub fs.readFile to return valid YAML
  const mockReadFile = async (path: string, _encoding: BufferEncoding) => {
    assert.equal(path, 'skills/test_form.yaml');
    return validYaml;
  };

  const result = await loadSkillImpl('test_form', 'skills/', mockReadFile);

  // Assert: correct parsing of all fields
  assert.equal(result.name, 'test_form');
  assert.equal(result.goal, 'Submit the product form with provided data');
  assert.equal(result.page_hints.url_pattern, 'https://example.com/products/*');
  assert.equal(result.page_hints.key_elements?.length, 1);
  assert.equal(result.page_hints.key_elements?.[0].description, 'Submit button');
  assert.deepEqual(result.constraints.require_confirmation, ['click_submit']);
  assert.deepEqual(result.constraints.forbidden_actions, ['navigate_away']);
});

test('should throw ZodError when required field is missing', async () => {
  const invalidYaml = `
name: test_form
page_hints:
  url_pattern: https://example.com/products/*
constraints:
  require_confirmation: []
`;

  const mockReadFile = async (_path: string, _encoding: BufferEncoding) => {
    return invalidYaml;
  };

  await assert.rejects(
    async () => loadSkillImpl('test_form', 'skills/', mockReadFile),
    (error: Error) => {
      assert.ok(error instanceof ZodError, 'Expected ZodError');
      const errorMessage = error.message.toLowerCase();
      assert.ok(
        errorMessage.includes('goal') && errorMessage.includes('required'),
        `Expected error to mention missing 'goal' field, got: ${error.message}`
      );
      return true;
    }
  );
});

test('should throw error when goal contains step sequence', async () => {
  const stepSequenceYaml = `
name: test_form
goal: "Step 1: Open the page, Step 2: Fill the form"
page_hints:
  url_pattern: https://example.com/products/*
constraints:
  require_confirmation: []
`;

  const mockReadFile = async (_path: string, _encoding: BufferEncoding) => {
    return stepSequenceYaml;
  };

  await assert.rejects(
    async () => loadSkillImpl('test_form', 'skills/', mockReadFile),
    (error: Error) => {
      assert.ok(error instanceof ZodError, 'Expected ZodError');
      const errorMessage = error.message.toLowerCase();
      assert.ok(
        errorMessage.includes('step sequence'),
        `Expected error to mention 'step sequence', got: ${error.message}`
      );
      return true;
    }
  );
});

test('should throw ENOENT when file does not exist', async () => {
  const enoentError = Object.assign(new Error('ENOENT: no such file or directory'), {
    code: 'ENOENT',
  });

  const mockReadFile = async (_path: string, _encoding: BufferEncoding) => {
    throw enoentError;
  };

  await assert.rejects(
    async () => loadSkillImpl('nonexistent', 'skills/', mockReadFile),
    (error: Error) => {
      assert.ok(
        error.message.includes('ENOENT') || error.message.includes('no such file'),
        `Expected ENOENT error, got: ${error.message}`
      );
      return true;
    }
  );
});

test('should throw error when filename does not match name field', async () => {
  const mismatchYaml = `
name: other_skill
goal: Do something else
page_hints:
  url_pattern: https://example.com/*
constraints:
  require_confirmation: []
`;

  const mockReadFile = async (_path: string, _encoding: BufferEncoding) => {
    return mismatchYaml;
  };

  await assert.rejects(
    async () => loadSkillImpl('test_form', 'skills/', mockReadFile),
    (error: Error) => {
      const errorMessage = error.message.toLowerCase();
      assert.ok(
        errorMessage.includes('mismatch'),
        `Expected error to mention 'mismatch', got: ${error.message}`
      );
      assert.ok(
        error.message.includes('test_form') && error.message.includes('other_skill'),
        `Expected error to show both filenames, got: ${error.message}`
      );
      return true;
    }
  );
});
