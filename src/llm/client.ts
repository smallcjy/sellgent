import OpenAI from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type { ToolCall } from './types.js';
import { withRetry, type RetryConfig, type RetryInfo } from './retry.js';
import { consumeStream } from './streamAccumulator.js';
import type { DenseEmbeddingContract, DenseEmbeddingProvider } from '../memory/jsonlMemoryStore.js';

/** LLM 一次返回：文字回复与/或工具调用。 */
export interface LlmResponse {
  /** 文字回复（可能为空）。 */
  text: string | null;
  /** 请求的工具调用（可能为空数组）。 */
  toolCalls: ToolCall[];
  /** 原始 assistant message，回写历史用。 */
  raw: ChatCompletionMessageParam;
}

/**
 * 一次 chat 的可选回调 —— 让流式文字与重试进度对用户可见。
 * 全部可选：不传则行为与一次性返回完整响应等价。
 */
export interface ChatOptions {
  /** 取消信号；透传给 SDK 请求级取消 + withRetry 每次 attempt 前检查。 */
  signal?: AbortSignal;
  /** 流式文字 delta，边到边推给 UI。 */
  onTextDelta?: (delta: string) => void;
  /** 每次重试前的进度信息。 */
  onRetry?: (info: RetryInfo) => void;
}

/** LLM 客户端接口 —— 便于循环以打桩实现做集成测，不消耗真实 token。 */
export interface LlmClient {
  chat(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    opts?: ChatOptions,
  ): Promise<LlmResponse>;
}

/** OpenAiClient 构造参数。base_url / apiKey / model 全从配置注入，不绑定厂商。 */
export interface OpenAiClientOptions {
  apiKey: string;
  baseURL: string;
  model: string;
  /** 单次请求超时（毫秒）。归可重试类，复用重试路径。 */
  timeoutMs: number;
  /** 重试参数。 */
  retry: RetryConfig;
}

/** OpenAI-compatible embedding endpoint options. Credentials stay in configuration only. */
export interface OpenAiEmbeddingClientOptions {
  apiKey: string;
  baseURL: string;
  model: string;
  dimensions: number;
  version: string;
  timeoutMs: number;
  retry: RetryConfig;
}

/**
 * Dense embedding adapter for OpenAI-compatible providers such as DashScope.
 *
 * It deliberately has no logging surface: neither retrieval text nor provider
 * responses can become runtime-visible diagnostics. SQLite owns the durable
 * vector format; this adapter only requests and validates a vector batch.
 */
export class OpenAiEmbeddingClient implements DenseEmbeddingProvider {
  readonly contract: DenseEmbeddingContract;
  private readonly client: OpenAI;

  constructor(private readonly opts: OpenAiEmbeddingClientOptions) {
    if (!Number.isSafeInteger(opts.dimensions) || opts.dimensions <= 0) {
      throw new Error('Embedding dimensions must be a positive integer.');
    }
    this.contract = {
      provider: 'openai-compatible',
      model: opts.model,
      version: opts.version,
      dimensions: opts.dimensions,
      normalization: 'l2',
      encoding: 'float32-le-v1',
    };
    this.client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  }

  async embed(texts: readonly string[], signal?: AbortSignal): Promise<readonly Float32Array[]> {
    if (texts.length === 0) return [];
    try {
      return await withRetry(
        async () => {
          const response = await this.client.embeddings.create(
            {
              model: this.opts.model,
              input: [...texts],
              dimensions: this.opts.dimensions,
              encoding_format: 'float',
            },
            { timeout: this.opts.timeoutMs, signal },
          );
          if (response.data.length !== texts.length) {
            throw new Error('Embedding response count did not match its request.');
          }
          return response.data.map((item) => normalizeEmbedding(item.embedding, this.opts.dimensions));
        },
        this.opts.retry,
        undefined,
        signal,
      );
    } catch {
      // Upstream errors sometimes echo request data. Keep the public failure
      // deliberately content-free so memory and knowledge text cannot leak.
      throw new Error('Embedding request failed.');
    }
  }
}

/**
 * 基于 openai SDK 的实现（凭证经配置注入）。
 *
 * 韧性全部收在客户端内：内部串起
 *   重试循环（withRetry）→ 原生超时 → 流式累积器（consumeStream）。
 * 对循环封装为一次 `chat` 调用，返回值仍是收齐的完整 LlmResponse。
 * 重试只包裹 LLM 请求，绝不包裹工具执行。
 */
export class OpenAiClient implements LlmClient {
  private client: OpenAI;

  constructor(private readonly opts: OpenAiClientOptions) {
    this.client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  }

  async chat(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    opts?: ChatOptions,
  ): Promise<LlmResponse> {
    return withRetry(
      async () => {
        const stream = await this.client.chat.completions.create(
          {
            model: this.opts.model,
            messages,
            tools,
            tool_choice: 'auto',
            stream: true, // 流式开
          },
          { timeout: this.opts.timeoutMs, signal: opts?.signal }, // SDK 原生超时 + 请求级取消
        );

        const response = await consumeStream(stream, opts?.onTextDelta);

        // 中转站异常防御（迁移自非流式版的等价检查）：流既无文字也无工具调用，
        // 多半是中转站把错误塞进了 body 而 HTTP 仍为 200。给可定位错误而非静默"完成"。
        if (response.text == null && response.toolCalls.length === 0) {
          throw new Error(
            'LLM returned an empty response (no text and no tool calls); ' +
              'the upstream relay may have returned an error body with HTTP 200.',
          );
        }
        return response;
      },
      this.opts.retry,
      opts?.onRetry,
      opts?.signal, // 取消不重试：withRetry 每次 attempt 前查 aborted
    );
  }
}

function normalizeEmbedding(values: readonly number[], dimensions: number): Float32Array {
  if (values.length !== dimensions) throw new Error('Embedding vector dimensions did not match configuration.');
  let squaredNorm = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) throw new Error('Embedding vector contained a non-finite value.');
    squaredNorm += value * value;
  }
  if (!Number.isFinite(squaredNorm) || squaredNorm <= 0) throw new Error('Embedding vector had zero norm.');
  const inverseNorm = 1 / Math.sqrt(squaredNorm);
  const vector = new Float32Array(values.length);
  for (let index = 0; index < values.length; index++) vector[index] = values[index]! * inverseNorm;
  return vector;
}
