import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  confirmOperation,
  confirmStrong,
  decoratePreviewWithRisk,
  renderPreview,
  renderBatchSummary,
  askBatchChoice,
  type OperationPreview,
} from './confirm.js';

const preview: OperationPreview = {
  kind: 'product',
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

// ── 批量确认原语 ──

const previews: OperationPreview[] = [
  {
    kind: 'product',
    action: 'Update price',
    productId: 'SKU12345',
    productTitle: "Men's cotton T-shirt, black, L",
    field: 'Price',
    currentValue: '¥59.00',
    targetValue: '¥49.00',
  },
  {
    kind: 'product',
    action: 'Update stock',
    productId: 'SKU67890',
    productTitle: 'High-waist jeans, blue, M',
    field: 'Stock',
    currentValue: '45 units',
    targetValue: '95 units',
  },
];

test('批量汇总：逐项含操作类型、商品 ID+标题、旧值→新值（完整披露）', () => {
  const text = renderBatchSummary(previews);
  // 项数披露
  assert.match(text, /2 pending write operations/);
  // 第一项
  assert.match(text, /Update price/);
  assert.match(text, /SKU12345/);
  assert.match(text, /Men's cotton T-shirt, black, L/);
  assert.match(text, /¥59\.00.*→.*¥49\.00/);
  // 第二项
  assert.match(text, /Update stock/);
  assert.match(text, /SKU67890/);
  assert.match(text, /High-waist jeans, blue, M/);
  assert.match(text, /45 units.*→.*95 units/);
});

test('三态选择：approve 关键字归 approve_all', async () => {
  assert.equal(await askBatchChoice(previews, async () => 'a'), 'approve_all');
  assert.equal(await askBatchChoice(previews, async () => 'A'), 'approve_all');
  assert.equal(await askBatchChoice(previews, async () => 'approve'), 'approve_all');
  assert.equal(await askBatchChoice(previews, async () => ' approve all '), 'approve_all');
});

test('三态选择：review 关键字归 review_each', async () => {
  assert.equal(await askBatchChoice(previews, async () => 'r'), 'review_each');
  assert.equal(await askBatchChoice(previews, async () => 'R'), 'review_each');
  assert.equal(await askBatchChoice(previews, async () => 'review'), 'review_each');
  assert.equal(await askBatchChoice(previews, async () => 'review each'), 'review_each');
});

test('三态选择：空 / 乱输入一律归 cancel（默认安全方向）', async () => {
  assert.equal(await askBatchChoice(previews, async () => 'c'), 'cancel');
  assert.equal(await askBatchChoice(previews, async () => ''), 'cancel');
  assert.equal(await askBatchChoice(previews, async () => 'yes'), 'cancel');
  assert.equal(await askBatchChoice(previews, async () => '确认'), 'cancel');
  assert.equal(await askBatchChoice(previews, async () => 'whatever'), 'cancel');
});

// ── 分级确认扩展 ──

test('confirmStrong：仅全词 yes 返回 true', async () => {
  assert.equal(await confirmStrong(preview, async () => 'yes'), true);
  assert.equal(await confirmStrong(preview, async () => 'YES'), true);
  assert.equal(await confirmStrong(preview, async () => ' yes '), true);
});

test('confirmStrong：单 y / 空 / 乱输入一律 false（强度更高）', async () => {
  assert.equal(await confirmStrong(preview, async () => 'y'), false);
  assert.equal(await confirmStrong(preview, async () => ''), false);
  assert.equal(await confirmStrong(preview, async () => 'yep'), false);
  assert.equal(await confirmStrong(preview, async () => 'no'), false);
});

test('decoratePreviewWithRisk：high → [HIGH RISK] 标注', () => {
  const decorated = decoratePreviewWithRisk(preview, 'high', false);
  assert.match(renderPreview(decorated), /\[HIGH RISK\]/);
});

test('decoratePreviewWithRisk：medium → [MEDIUM RISK] 标注', () => {
  const decorated = decoratePreviewWithRisk(preview, 'medium', false);
  assert.match(renderPreview(decorated), /\[MEDIUM RISK\]/);
});

test('decoratePreviewWithRisk：硬门命中 → 追加 manual-required 说明', () => {
  const decorated = decoratePreviewWithRisk(preview, 'high', true);
  assert.match(renderPreview(decorated), /manual confirmation required/i);
});

test('decoratePreviewWithRisk：low 非硬门 → 无标注', () => {
  const decorated = decoratePreviewWithRisk(preview, 'low', false);
  assert.equal(decorated.action, preview.action); // 原样
});
