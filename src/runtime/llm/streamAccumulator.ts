import type { ChatCompletionChunk } from 'openai/resources/chat/completions';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
} from 'openai/resources/chat/completions';
import type { LlmResponse, ProviderUsage, ToolCall } from './types.js';

/** 累积中的单个 tool_call 分片状态。 */
interface ToolCallAcc {
  id: string;
  name: string;
  args: string;
}

/**
 * 消费 openai 流式 chunk，组装成一次完整 LlmResponse。
 *
 * 关键点：
 * - 文字 delta 边到边经 onTextDelta 推给 UI（即时可见）；
 * - tool_call 的 arguments 分片按 index 累积，流结束后才组装 —— 绝不在参数
 *   未收齐时交给循环，避免门控看到不完整的调用参数。
 *
 * 不在此 JSON.parse：保留 rawArguments，交给循环既有的 zod 校验路径处理
 * （坏 JSON 走「回写错误、不执行」分支，职责单一）。
 */
export async function consumeStream(
  stream: AsyncIterable<ChatCompletionChunk>,
  onTextDelta?: (delta: string) => void,
): Promise<LlmResponse> {
  let text = '';
  const toolAcc = new Map<number, ToolCallAcc>();
  let usage: ProviderUsage | null = null;

  for await (const chunk of stream) {
    if (chunk.usage) {
      usage = {
        inputTokens: chunk.usage.prompt_tokens,
        outputTokens: chunk.usage.completion_tokens,
        totalTokens: chunk.usage.total_tokens,
      };
    }
    const delta = chunk.choices[0]?.delta;
    if (!delta) continue;

    if (delta.content) {
      text += delta.content;
      onTextDelta?.(delta.content);
    }

    for (const tc of delta.tool_calls ?? []) {
      const e = toolAcc.get(tc.index) ?? { id: '', name: '', args: '' };
      if (tc.id) e.id = tc.id;
      if (tc.function?.name) e.name = tc.function.name;
      if (tc.function?.arguments) e.args += tc.function.arguments;
      toolAcc.set(tc.index, e);
    }
  }

  // 流结束才组装：按 index 排序；跳过无 name 的幽灵 call（OpenHarness 细节）。
  const accepted = [...toolAcc.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, e]) => e)
    .filter((e) => e.name);

  const toolCalls: ToolCall[] = accepted.map((e) => ({
    id: e.id,
    name: e.name,
    rawArguments: e.args,
  }));

  return {
    text: text || null,
    toolCalls,
    raw: assembleRawMessage(text, accepted),
    usage,
  };
}

/** 把累积结果组装回 assistant message，结构与非流式 SDK 返回一致，供历史回写。 */
function assembleRawMessage(
  text: string,
  accepted: ToolCallAcc[],
): ChatCompletionMessageParam {
  const msg: ChatCompletionMessageParam = {
    role: 'assistant',
    content: text || null,
  };
  if (accepted.length > 0) {
    const toolCalls: ChatCompletionMessageToolCall[] = accepted.map((e) => ({
      id: e.id,
      type: 'function',
      function: { name: e.name, arguments: e.args },
    }));
    (msg as { tool_calls?: ChatCompletionMessageToolCall[] }).tool_calls =
      toolCalls;
  }
  return msg;
}
