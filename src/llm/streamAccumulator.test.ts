import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatCompletionChunk } from 'openai/resources/chat/completions';
import { consumeStream } from './streamAccumulator.js';

/** 把一组 delta 包成最小合法 chunk 序列（异步可迭代）。 */
async function* makeStream(
  deltas: ChatCompletionChunk.Choice.Delta[],
): AsyncIterable<ChatCompletionChunk> {
  for (const delta of deltas) {
    yield {
      id: 'chunk',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'stub',
      choices: [{ index: 0, delta, finish_reason: null }],
    } as ChatCompletionChunk;
  }
}

test('文字 delta 拼接 + onTextDelta 边到边触发', async () => {
  const seen: string[] = [];
  const res = await consumeStream(
    makeStream([{ content: 'Hel' }, { content: 'lo ' }, { content: 'world' }]),
    (d) => seen.push(d),
  );
  assert.equal(res.text, 'Hello world');
  assert.deepEqual(seen, ['Hel', 'lo ', 'world']); // 三次，顺序保持
  assert.equal(res.toolCalls.length, 0);
});

test('tool_call 分片按 index 累积，收齐后组装', async () => {
  const res = await consumeStream(
    makeStream([
      {
        tool_calls: [
          { index: 0, id: 'call_1', type: 'function', function: { name: 'update_price', arguments: '{"prod' } },
        ],
      },
      {
        tool_calls: [
          { index: 0, function: { arguments: 'uctId":"SKU1","newP' } },
        ],
      },
      {
        tool_calls: [{ index: 0, function: { arguments: 'rice":49}' } }],
      },
    ]),
  );
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].id, 'call_1');
  assert.equal(res.toolCalls[0].name, 'update_price');
  assert.equal(res.toolCalls[0].rawArguments, '{"productId":"SKU1","newPrice":49}');
  // 不在累积器内 parse：rawArguments 是拼好的原始字符串。
  assert.deepEqual(JSON.parse(res.toolCalls[0].rawArguments), {
    productId: 'SKU1',
    newPrice: 49,
  });
});

test('多个 tool_call 按 index 各自收齐并排序', async () => {
  const res = await consumeStream(
    makeStream([
      {
        tool_calls: [
          { index: 1, id: 'b', type: 'function', function: { name: 'two', arguments: '{}' } },
          { index: 0, id: 'a', type: 'function', function: { name: 'one', arguments: '{}' } },
        ],
      },
    ]),
  );
  assert.equal(res.toolCalls.length, 2);
  assert.equal(res.toolCalls[0].name, 'one'); // index 0 在前
  assert.equal(res.toolCalls[1].name, 'two');
});

test('跳过无 name 的幽灵 tool_call', async () => {
  const res = await consumeStream(
    makeStream([
      {
        tool_calls: [
          { index: 0, id: 'real', type: 'function', function: { name: 'query_product', arguments: '{}' } },
          { index: 1, function: { arguments: '{"x":1}' } }, // 无 name → 幽灵
        ],
      },
    ]),
  );
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].name, 'query_product');
});

test('文字 + tool_call 混合：text 与 toolCalls 都正确', async () => {
  const res = await consumeStream(
    makeStream([
      { content: 'Let me check.' },
      {
        tool_calls: [
          { index: 0, id: 'c1', type: 'function', function: { name: 'query_product', arguments: '{"productId":"SKU1"}' } },
        ],
      },
    ]),
  );
  assert.equal(res.text, 'Let me check.');
  assert.equal(res.toolCalls.length, 1);
  // raw 携带 tool_calls，供历史回写。
  const raw = res.raw as { tool_calls?: unknown[] };
  assert.equal(raw.tool_calls?.length, 1);
});

test('空流：text 为 null，无 tool_calls', async () => {
  const res = await consumeStream(makeStream([]));
  assert.equal(res.text, null);
  assert.equal(res.toolCalls.length, 0);
});
