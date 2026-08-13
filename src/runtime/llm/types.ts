import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type { RetryInfo } from './retry.js';

/** One tool call requested by the model. Part of the LLM wire protocol, not the kernel. */
export interface ToolCall {
  /** OpenAI tool call id; results must be written back against it. */
  id: string;
  /** Tool name. */
  name: string;
  /** Raw argument string as emitted by the model (JSON text, possibly malformed). */
  rawArguments: string;
}

/** One complete model response, ready to append to the conversation. */
export interface LlmResponse {
  text: string | null;
  toolCalls: ToolCall[];
  raw: ChatCompletionMessageParam;
}

/** Optional UI and cancellation hooks for a single chat request. */
export interface ChatOptions {
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onRetry?: (info: RetryInfo) => void;
}

/** The loop-facing LLM contract; concrete clients own SDK transport details. */
export interface LlmClient {
  readonly retryCount?: number;
  chat(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    opts?: ChatOptions,
  ): Promise<LlmResponse>;
}
