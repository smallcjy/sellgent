import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  confirmOperation,
  renderPreview,
  type OperationPreview,
} from './confirm.js';

const preview: OperationPreview = {
  action: 'Update price',
  productId: 'SKU12345',
  productTitle: "Men's cotton T-shirt, black, L",
  field: 'Price',
  currentValue: '¥59.00',
  targetValue: '¥49.00',
};

test('预览含四要素', () => {
  const text = renderPreview(preview);
  assert.match(text, /Update price/);
  assert.match(text, /SKU12345/);
  assert.match(text, /Men's cotton T-shirt, black, L/);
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
