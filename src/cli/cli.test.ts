import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatToolArgs } from './cli.js';

test('CLI tool labels redact unknown and credential-shaped arguments', () => {
  assert.equal(formatToolArgs({ token: 'sentinel-token', nested: { password: 'sentinel-password' } }), '<REDACTED ARGS>');
  assert.equal(formatToolArgs({ fill_value: 'sentinel-fill-value' }), '<REDACTED ARGS>');
  assert.doesNotMatch(formatToolArgs({ unknown: 'sentinel-unknown' }), /sentinel-unknown/);
  assert.equal(formatToolArgs({ unknown: 'sentinel-unknown' }), '<REDACTED ARGS>');
});
