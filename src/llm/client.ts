import OpenAI from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type { ToolCall } from '../agent/types.js';

/** LLM 一次返回：文字回复与/或工具调用。 */
export interface LlmResponse {
  /** 文字回复（可能为空）。 */
  text: string | null;
  /** 请求的工具调用（可能为空数组）。 */
  toolCalls: ToolCall[];
  /** 原始 assistant message，回写历史用。 */
  raw: ChatCompletionMessageParam;
}

/** LLM 客户端接口 —— 便于循环以打桩实现做集成测，不消耗真实 token。 */
export interface LlmClient {
  chat(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
  ): Promise<LlmResponse>;
}

/**
 * 基于 openai SDK 的实现。base_url / apiKey / model 全从配置注入（NF-3.1），
 * 不绑定厂商。API 失败 / 超时 / 限流时抛出，由 agent 循环捕获并安全终止（NF-2.1）。
 */
export class OpenAiClient implements LlmClient {
  private client: OpenAI;

  constructor(
    private readonly opts: { apiKey: string; baseURL: string; model: string },
  ) {
    this.client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  }

  async chat(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
  ): Promise<LlmResponse> {
    const completion = await this.client.chat.completions.create({
      model: this.opts.model,
      messages,
      tools,
      tool_choice: 'auto',
    });

    // 中转站可能返回不符合 OpenAI 规范的结构（如错误信息塞在 body、HTTP 仍为 200）。
    // 此时 choices 缺失，原样暴露返回体便于定位，而非抛出无意义的下标错误。
    const choice = completion?.choices?.[0];
    if (!choice) {
      const dump = JSON.stringify(completion);
      throw new Error(
        `LLM 返回结构异常：缺少 choices。原始返回：${truncate(dump, 800)}`,
      );
    }
    const msg = choice.message;
    if (!msg) {
      throw new Error(
        `LLM 返回结构异常：choices[0] 缺少 message。原始返回：${truncate(
          JSON.stringify(completion),
          800,
        )}`,
      );
    }

    const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      rawArguments: tc.function.arguments ?? '',
    }));

    return {
      text: msg.content ?? null,
      toolCalls,
      raw: msg as ChatCompletionMessageParam,
    };
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…(已截断)' : s;
}
