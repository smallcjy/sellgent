import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  confirmOperation,
  renderPreview,
  type OperationPreview,
} from './confirm.js';

const preview: OperationPreview = {
  action: '修改价格',
  productId: 'SKU12345',
  productTitle: '男士纯棉短袖T恤 黑色 L',
  field: '价格',
  currentValue: '¥59.00',
  targetValue: '¥49.00',
};

test('预览含四要素', () => {
  const text = renderPreview(preview);
  assert.match(text, /修改价格/);
  assert.match(text, /SKU12345/);
  assert.match(text, /男士纯棉短袖T恤 黑色 L/);
  assert.match(text, /¥59\.00.*→.*¥49\.00/);
});

test('输入 y 视为确认', async () => {
  assert.equal(await confirmOperation(preview, async () => 'y'), true);
  assert.equal(await confirmOperation(preview, async () => 'Y'), true);
  assert.equal(await confirmOperation(preview, async () => 'yes'), true);
  assert.equal(await confirmOperation(preview, async () => ' YES '), true);
});

test('其余输入一律取消', async () => {
  assert.equal(await confirmOperation(preview, async () => 'n'), false);
  assert.equal(await confirmOperation(preview, async () => ''), false);
  assert.equal(await confirmOperation(preview, async () => '确认'), false);
  assert.equal(await confirmOperation(preview, async () => 'yep'), false);
});
