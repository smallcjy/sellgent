import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InMemoryEphemeralRuntimeInputChannel } from './ephemeralRuntimeInputChannel.js';

const spec = { name: 'contact_email', purpose: 'provide the contact email for the form', sensitivity: 'personal_or_business' as const };

test('runtime input values are one-shot and absent from opaque references', async () => {
  const value = 'private-contact@example.test';
  const channel = new InMemoryEphemeralRuntimeInputChannel(async () => value);
  const ref = await channel.request(spec);
  assert.doesNotMatch(JSON.stringify(ref), /private-contact@example\.test/);
  assert.equal(channel.consumeOnce(ref, 'action-1'), value);
  assert.throws(() => channel.consumeOnce(ref, 'action-1'), /unavailable/);
});

test('disposing runtime input prevents later consumption', async () => {
  const channel = new InMemoryEphemeralRuntimeInputChannel(async () => 'personal-value');
  const ref = await channel.request(spec);
  channel.dispose(ref);
  assert.throws(() => channel.consumeOnce(ref, 'action-1'), /unavailable/);
});
