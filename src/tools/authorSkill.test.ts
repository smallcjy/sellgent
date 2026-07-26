import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorSkillTool } from './authorSkill.js';
import { SkillAuthoringService } from '../authoring/skillAuthoringService.js';
import type { SkillDefinition } from '../skill/types.js';

const definition: SkillDefinition = { name: 'submit-form', goal: 'Submit form', page_hints: { url_pattern: 'https://example.test/*' }, constraints: {} };

function service() {
  let saves = 0;
  const instance = new SkillAuthoringService({
    generator: { async generate() { return definition; } },
    validateDefinition: async () => ({ success: true, reason: 'goal_achieved', rounds: 1, history: [] }),
    repository: { async inspect() { return undefined; }, async save(value: SkillDefinition) { saves++; return { name: value.name, contentHash: 'a'.repeat(64) }; } },
  });
  return { instance, saves: () => saves };
}

test('author_skill drives preview, validation, and save with separate approvals', async () => {
  const harness = service();
  const decisions = ['approve', 'approve'];
  const result: any = await authorSkillTool.handler({ goal: 'Submit the visible form.' }, { authoringService: harness.instance, ask: async () => decisions.shift()!, execution: { runId: 'authoring-1' } } as any);
  assert.equal(result.success, true);
  assert.equal(harness.saves(), 1);
  assert.deepEqual((result as any).authoring, { status: 'saved', name: 'submit-form' });
});

test('author_skill cancellation disposes candidate without saving', async () => {
  const harness = service();
  const result: any = await authorSkillTool.handler({ goal: 'Submit the visible form.' }, { authoringService: harness.instance, ask: async () => 'cancel', execution: { runId: 'authoring-2' } } as any);
  assert.equal(result.success, true);
  assert.equal(harness.saves(), 0);
  harness.instance.cancelAndDispose();
  assert.equal(harness.instance.store.get('candidate-1'), undefined);
});
