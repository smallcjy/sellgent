import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type { RetryInfo } from './retry.js';

/** 模型请求的一次工具调用，属于 LLM 线协议而非 Kernel 内部状态。 */
export interface ToolCall {
  /** OpenAI tool call ID；工具结果必须用它配对回填。 */
  id: string;
  /** 线协议中的工具名。 */
  name: string;
  /** 模型原样输出的参数文本；可能不是合法 JSON，解析责任属于分发边界。 */
  rawArguments: string;
}

/** Provider 对一次完整主模型响应返回的计费 token 事实。 */
export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/** 已完整收流、可按协议写入对话历史的模型响应。 */
export interface LlmResponse {
  text: string | null;
  toolCalls: ToolCall[];
  raw: ChatCompletionMessageParam;
  /** `null` 表示 provider 未返回 usage；Kernel 必须在执行该响应的动作前失败关闭。 */
  usage: ProviderUsage | null;
}

/** 单次 LLM 请求的取消与增量呈现钩子。 */
export interface ChatOptions {
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onRetry?: (info: RetryInfo) => void;
}

/** Kernel 主循环依赖的 LLM 边界；具体客户端独占 SDK 与传输细节。 */
export interface LlmClient {
  /** Run 创建时记录的稳定模型身份；自定义客户端可省略。 */
  readonly modelId?: string;
  readonly retryCount?: number;
  chat(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    opts?: ChatOptions,
  ): Promise<LlmResponse>;
}
