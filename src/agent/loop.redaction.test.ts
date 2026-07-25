import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactCliToolArguments } from './loop.js';

test('CLI tool-call display redacts fill values and credential-shaped values', () => {
  const value = redactCliToolArguments('fill_field', JSON.stringify({
    element_description: 'Password',
    value: 'form-secret',
    password: 'password-secret',
    nested: { token: 'token-secret', otp: '123456', captcha_value: 'captcha-secret' },
  }));
  const text = JSON.stringify(value);
  assert.match(text, /<REDACTED VALUE>/);
  assert.doesNotMatch(text, /form-secret|password-secret|token-secret|123456|captcha-secret/);
});

test('CLI tool-call display redacts sensitive values for non-fill tools', () => {
  const value = redactCliToolArguments('custom_tool', JSON.stringify({ authorization: 'Bearer secret', query: 'visible' }));
  const text = JSON.stringify(value);
  assert.match(text, /visible/);
  assert.doesNotMatch(text, /Bearer secret/);
});
