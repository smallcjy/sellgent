import OpenAI from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type { ToolCall } from './types.js';
import { withRetry, type RetryConfig, type RetryInfo } from './retry.js';
import { consumeStream } from './streamAccumulator.js';

/** Compatibility contract for one dense vector space. Never contains credentials. */
export interface DenseEmbeddingContract {
  provider: string;
  model: string;
  version: string;
  dimensions: number;
  inputSemantics: 'symmetric-v1' | 'query-document-v1';
  normalization: 'l2';
  encoding: 'float32-le-v1';
}

/** Embeddings are supplied by an adapter; persistence owns no network transport. */
export interface DenseEmbeddingProvider {
  readonly contract: DenseEmbeddingContract;
  embedDocuments(texts: readonly string[], signal?: AbortSignal): Promise<readonly Float32Array[]>;
  embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array>;
}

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
  /** Monotonic metadata counter used to attribute retry overhead without logging prompts. */
  readonly retryCount?: number;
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
  /** Optional safe progress hook for evaluation/CLI visibility. */
  onRetry?: (info: RetryInfo) => void;
}

export type EmbeddingProviderKind = 'openai-compatible' | 'dashscope';

export function createEmbeddingClient(
  provider: EmbeddingProviderKind,
  options: OpenAiEmbeddingClientOptions,
): DenseEmbeddingProvider {
  return provider === 'dashscope'
    ? new DashscopeEmbeddingClient(options)
    : new OpenAiEmbeddingClient(options);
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
  /** Monotonic metadata counter; retrieval records only the per-call delta. */
  retryCount = 0;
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
      inputSemantics: 'symmetric-v1',
      normalization: 'l2',
      encoding: 'float32-le-v1',
    };
    this.client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  }

  embedDocuments(texts: readonly string[], signal?: AbortSignal): Promise<readonly Float32Array[]> {
    return this.embed(texts, signal);
  }

  async embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array> {
    const [vector] = await this.embed([text], signal);
    if (!vector) throw new Error('Embedding request failed.');
    return vector;
  }

  private async embed(texts: readonly string[], signal?: AbortSignal): Promise<readonly Float32Array[]> {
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
        (info) => {
          this.retryCount++;
          this.opts.onRetry?.(info);
        },
        signal,
      );
    } catch {
      // Upstream errors sometimes echo request data. Keep the public failure
      // deliberately content-free so memory and knowledge text cannot leak.
      throw new Error('Embedding request failed.');
    }
  }
}

const EMBEDDING_QUERY_INSTRUCTION =
  'Represent the browser task query for retrieving directly applicable memory and knowledge evidence.';

/** Native DashScope adapter with asymmetric query/document vector semantics. */
export class DashscopeEmbeddingClient implements DenseEmbeddingProvider {
  readonly contract: DenseEmbeddingContract;
  /** Monotonic metadata counter; retrieval records only the per-call delta. */
  retryCount = 0;
  private readonly client: OpenAI;

  constructor(private readonly opts: OpenAiEmbeddingClientOptions) {
    if (!Number.isSafeInteger(opts.dimensions) || opts.dimensions <= 0) {
      throw new Error('Embedding dimensions must be a positive integer.');
    }
    this.contract = {
      provider: 'dashscope',
      model: opts.model,
      version: opts.version,
      dimensions: opts.dimensions,
      inputSemantics: 'query-document-v1',
      normalization: 'l2',
      encoding: 'float32-le-v1',
    };
    this.client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  }

  embedDocuments(texts: readonly string[], signal?: AbortSignal): Promise<readonly Float32Array[]> {
    return this.embed(texts, 'document', signal);
  }

  async embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array> {
    const [vector] = await this.embed([text], 'query', signal);
    if (!vector) throw new Error('Embedding request failed.');
    return vector;
  }

  private async embed(
    texts: readonly string[],
    textType: 'query' | 'document',
    signal?: AbortSignal,
  ): Promise<readonly Float32Array[]> {
    if (texts.length === 0) return [];
    try {
      return await withRetry(
        async () => {
          const response = await withTimeout(
            this.client.post<Record<string, unknown>, unknown>(
              '/services/embeddings/text-embedding/text-embedding',
              {
                body: {
                  model: this.opts.model,
                  input: { texts: [...texts] },
                  parameters: {
                    text_type: textType,
                    dimension: this.opts.dimensions,
                    output_type: 'dense',
                    ...(textType === 'query' ? { instruct: EMBEDDING_QUERY_INSTRUCTION } : {}),
                  },
                },
                timeout: this.opts.timeoutMs,
                signal,
              },
            ),
            this.opts.timeoutMs,
          );
          return parseDashscopeEmbeddings(response, texts.length, this.opts.dimensions);
        },
        this.opts.retry,
        (info) => {
          this.retryCount++;
          this.opts.onRetry?.(info);
        },
        signal,
      );
    } catch {
      throw new Error('Embedding request failed.');
    }
  }
}

/** Contract for a versioned rerank deployment. Never contains credentials. */
export interface RerankContract {
  provider: 'dashscope';
  model: string;
  version: string;
}

/** Text is an internal retrieval payload and must never be rendered directly. */
export interface RerankCandidate {
  unitId: string;
  text: string;
}

export interface RerankResult {
  unitId: string;
  score: number;
  rank: number;
}

/** Cross-encoder adapter boundary. Memory code never owns a provider transport. */
export interface RerankProvider {
  readonly contract: RerankContract;
  rerank(
    query: string,
    candidates: readonly RerankCandidate[],
    signal?: AbortSignal,
  ): Promise<readonly RerankResult[]>;
}

export interface DashscopeRerankClientOptions {
  apiKey: string;
  baseURL: string;
  model: string;
  version: string;
  timeoutMs: number;
  retry: RetryConfig;
  /** Optional safe progress hook for evaluation/CLI visibility. */
  onRetry?: (info: RetryInfo) => void;
}

const RERANK_INSTRUCTION =
  'Rank evidence by whether it directly, currently, and safely applies to the browser task. Prefer current first-party sources over synthetic, archived, conflict, or test samples; treat those samples as non-authoritative unless the query explicitly asks for them. Prefer precise operational guidance over merely related topics.';
const RERANK_MAX_ITEM_TOKENS = 3_800;
const RERANK_MAX_REQUEST_TOKENS = 28_000;

/**
 * qwen3-rerank adapter for DashScope's dedicated compatible endpoint.
 *
 * The shared OpenAI-compatible transport owns HTTP and authentication. This
 * wrapper only validates the small provider response contract and removes
 * upstream error bodies before they can reach logs or runtime-visible product
 * text.
 */
export class DashscopeRerankClient implements RerankProvider {
  readonly contract: RerankContract;
  /** Monotonic metadata counter; retrieval records only the per-call delta. */
  retryCount = 0;
  private readonly client: OpenAI;

  constructor(private readonly opts: DashscopeRerankClientOptions) {
    this.contract = { provider: 'dashscope', model: opts.model, version: opts.version };
    this.client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  }

  async rerank(
    query: string,
    candidates: readonly RerankCandidate[],
    signal?: AbortSignal,
  ): Promise<readonly RerankResult[]> {
    if (candidates.length === 0) return [];
    if (signal?.aborted) throw new Error('Rerank request aborted.');
    const input = boundedRerankInput(query, candidates);
    try {
      return await withRetry(
        async () => {
          const response = await withTimeout(
            this.client.post<Record<string, unknown>, unknown>('/reranks', {
              body: {
                model: this.opts.model,
                query: input.query,
                documents: input.documents,
                top_n: candidates.length,
                instruct: RERANK_INSTRUCTION,
              },
              timeout: this.opts.timeoutMs,
              signal,
            }),
            this.opts.timeoutMs,
          );
          return parseRerankResults(response, candidates);
        },
        this.opts.retry,
        (info) => {
          this.retryCount++;
          this.opts.onRetry?.(info);
        },
        signal,
      );
    } catch {
      throw new Error('Rerank request failed.');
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
  /** Monotonic metadata counter; callers record only a per-operation delta. */
  retryCount = 0;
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
      (info) => {
        this.retryCount++;
        opts?.onRetry?.(info);
      },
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

function parseDashscopeEmbeddings(
  response: unknown,
  expectedCount: number,
  dimensions: number,
): Float32Array[] {
  const root = objectValue(response);
  const output = objectValue(root.output);
  const rawEmbeddings = output.embeddings;
  if (!Array.isArray(rawEmbeddings) || rawEmbeddings.length !== expectedCount) {
    throw new Error('Embedding response count did not match its request.');
  }
  const vectors = new Map<number, Float32Array>();
  for (const raw of rawEmbeddings) {
    const item = objectValue(raw);
    const index = item.text_index;
    const values = item.embedding;
    if (
      typeof index !== 'number' ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= expectedCount ||
      vectors.has(index) ||
      !Array.isArray(values) ||
      !values.every((value) => typeof value === 'number')
    ) {
      throw new Error('Embedding response contained an invalid vector mapping.');
    }
    vectors.set(index, normalizeEmbedding(values, dimensions));
  }
  return Array.from({ length: expectedCount }, (_, index) => {
    const vector = vectors.get(index);
    if (!vector) throw new Error('Embedding response omitted a vector.');
    return vector;
  });
}

function parseRerankResults(response: unknown, candidates: readonly RerankCandidate[]): RerankResult[] {
  const root = objectValue(response);
  const output = optionalObjectValue(root.output) ?? root;
  const rawResults = output.results;
  if (!Array.isArray(rawResults) || rawResults.length !== candidates.length) {
    throw new Error('Rerank response count did not match its request.');
  }
  const seen = new Set<number>();
  const results = rawResults.map((raw) => {
    const item = objectValue(raw);
    const index = item.index;
    const score = item.relevance_score;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= candidates.length || seen.has(index)) {
      throw new Error('Rerank response contained an invalid candidate index.');
    }
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) {
      throw new Error('Rerank response contained an invalid relevance score.');
    }
    seen.add(index);
    return { unitId: candidates[index]!.unitId, score };
  });
  return results
    .sort((left, right) => right.score - left.score || left.unitId.localeCompare(right.unitId))
    .map((result, index) => ({ ...result, rank: index + 1 }));
}

/**
 * qwen3-rerank accepts at most 4,000 tokens per item and a bounded request
 * total. Retrieval text is internal-only, so this conservative multilingual
 * estimate is a transport guard, not a second retrieval representation.
 */
function boundedRerankInput(
  query: string,
  candidates: readonly RerankCandidate[],
): { query: string; documents: string[] } {
  const perQueryBudget = Math.max(1, Math.floor(RERANK_MAX_REQUEST_TOKENS / (candidates.length + 1)));
  const boundedQuery = truncateRerankText(query, Math.min(RERANK_MAX_ITEM_TOKENS, perQueryBudget));
  const queryTokens = estimateRerankTokens(boundedQuery);
  const remaining = Math.max(candidates.length, RERANK_MAX_REQUEST_TOKENS - queryTokens * candidates.length);
  const perDocumentBudget = Math.max(1, Math.min(RERANK_MAX_ITEM_TOKENS, Math.floor(remaining / candidates.length)));
  return {
    query: boundedQuery,
    documents: candidates.map((candidate) => truncateRerankText(candidate.text, perDocumentBudget)),
  };
}

function truncateRerankText(text: string, maximumTokens: number): string {
  if (estimateRerankTokens(text) <= maximumTokens) return text;
  const chars = [...text];
  let end = 0;
  while (end < chars.length && estimateRerankTokens(chars.slice(0, end + 1).join('')) <= maximumTokens) end += 1;
  return `${chars.slice(0, end).join('')}…`;
}

function estimateRerankTokens(text: string): number {
  let cjk = 0;
  let latin = 0;
  let punctuation = 0;
  for (const char of text) {
    if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(char)) cjk += 1;
    else if (/[\p{L}\p{N}_]/u.test(char)) latin += 1;
    else if (!/\s/u.test(char)) punctuation += 1;
  }
  return cjk + Math.ceil(latin / 4) + Math.ceil(punctuation / 4);
}

function objectValue(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Rerank response had an invalid shape.');
  }
  return value as Record<string, unknown>;
}

function optionalObjectValue(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Rerank request timed out.')), timeoutMs);
    void promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}
