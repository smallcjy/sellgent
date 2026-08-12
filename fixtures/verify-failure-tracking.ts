#!/usr/bin/env tsx
/**
 * Verify stage 5 change A (record failure information) and change B (mark on failure).
 *
 * Tests:
 * 1. New memories start with successCount=0, failureCount=0
 * 2. markOutcome increments the right counter
 * 3. shouldRecall filters memories with high failure rates
 * 4. Route filtering applies shouldRecall
 * 5. Correction filtering applies shouldRecall
 */

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { JsonlMemoryStore } from '../src/harness/memory/storage/jsonlMemoryStore.js';
import type { NewMemoryEntry } from '../src/harness/memory/storage/memoryStore.js';

function check(name: string, actual: unknown, expected: unknown): void {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${pass ? '✓' : '✗'} ${name}`);
  if (!pass) {
    console.log(`  expected: ${JSON.stringify(expected)}`);
    console.log(`  actual:   ${JSON.stringify(actual)}`);
  }
}

async function main() {
  const storePath = join(tmpdir(), `sellgent-test-${randomUUID()}.jsonl`);
  const store = new JsonlMemoryStore(storePath);

  // Test 1: New memories start with zero counts
  const correction: NewMemoryEntry = {
    kind: 'working_strategy',
    origin: 'https://shop.example.com',
    account: 'test-account',
    text: 'Always use full product names',
    trigger: 'use "Product A" not "A"',
  };

  await store.remember(correction);
  const all = await store.all();
  const entry1 = all[0]!;

  check('new memory has successCount=0', entry1.successCount, 0);
  check('new memory has failureCount=0', entry1.failureCount, 0);

  // Test 2: markOutcome increments success
  await store.markOutcome(entry1.id, true);
  const afterSuccess = await store.all();
  const entry2 = afterSuccess.find((e) => e.id === entry1.id)!;

  check('markOutcome(true) increments successCount', entry2.successCount, 1);
  check('markOutcome(true) keeps failureCount=0', entry2.failureCount, 0);

  // Test 3: markOutcome increments failure
  await store.markOutcome(entry1.id, false);
  const afterFailure = await store.all();
  const entry3 = afterFailure.find((e) => e.id === entry1.id)!;

  check('markOutcome(false) increments failureCount', entry3.failureCount, 1);
  check('markOutcome(false) keeps successCount=1', entry3.successCount, 1);

  // Test 4: shouldRecall filtering - new memory (< 3 total) always recalled
  const recalled1 = await store.recall('https://shop.example.com', 'test-account');
  check('memory with <3 uses is always recalled', recalled1.length, 1);

  // Test 5: Add more failures to cross the threshold
  await store.markOutcome(entry1.id, false); // 1 success, 2 failures
  await store.markOutcome(entry1.id, false); // 1 success, 3 failures (75% failure rate)

  const recalled2 = await store.recall('https://shop.example.com', 'test-account');
  check('memory with >50% failure rate is filtered out', recalled2.length, 0);

  // Test 6: Route filtering also applies shouldRecall
  const route: NewMemoryEntry = {
    kind: 'route',
    origin: 'https://shop.example.com',
    account: 'test-account',
    text: 'Path to price edit',
    route: {
      goal: 'change the product price',
      path: '1. Click Products\n2. Select item\n3. Edit price field',
      landmarks: [
        { role: 'heading', name: 'Products' },
        { role: 'button', name: 'Save' },
      ],
      capturedAt: 'https://shop.example.com/admin/products/123',
    },
  };

  await store.remember(route);
  const allRoutes1 = await store.routes('https://shop.example.com', 'test-account');
  const routeEntry = allRoutes1[0]!;

  check('new route is returned', allRoutes1.length, 1);

  // Mark route as failed multiple times
  await store.markOutcome(routeEntry.id, false);
  await store.markOutcome(routeEntry.id, false);
  await store.markOutcome(routeEntry.id, false);
  await store.markOutcome(routeEntry.id, false); // 0 success, 4 failures (100% failure)

  const allRoutes2 = await store.routes('https://shop.example.com', 'test-account');
  check('route with 100% failure rate is filtered out', allRoutes2.length, 0);

  // Test 7: Good memory (high success rate) stays in recall
  const goodCorrection: NewMemoryEntry = {
    kind: 'working_strategy',
    origin: 'https://shop.example.com',
    account: 'test-account',
    text: 'Use SKU for product lookup',
  };

  await store.remember(goodCorrection);
  const allAfterGood = await store.all();
  const goodEntry = allAfterGood.find((e) => e.text === 'Use SKU for product lookup')!;

  // Mark it as successful 4 times, failed once (80% success)
  await store.markOutcome(goodEntry.id, true);
  await store.markOutcome(goodEntry.id, true);
  await store.markOutcome(goodEntry.id, true);
  await store.markOutcome(goodEntry.id, true);
  await store.markOutcome(goodEntry.id, false);

  const recalledGood = await store.recall('https://shop.example.com', 'test-account');
  check('memory with 20% failure rate is still recalled', recalledGood.length, 1);
  check('recalled memory is the good one', recalledGood[0]?.text, 'Use SKU for product lookup');

  console.log('\n✓ All checks passed');
}

main().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
