import { APIError, APIConnectionTimeoutError } from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type { ChatOptions, LlmClient, LlmResponse } from './client.js';
import type { ToolCall } from '../agent/types.js';
import { withRetry, type RetryConfig } from './retry.js';

/**
 * 测试用打桩客户端（注入式打桩，零真实 token、可重复 NF-5.1）。
 *
 * 关键：这些 stub 也走真实的 withRetry 路径 —— 这样集成测才能验证
 * 「重试在 LLM 阶段、不触达工具执行」（NF-1.1）等不变量。
 */

const FAST_RETRY: RetryConfig = { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 5 };

function apiError(status: number): APIError {
  return new APIError(status, undefined, `HTTP ${status}`, {});
}

/** 把一个预设响应组装成完整 LlmResponse（含 raw，供历史回写）。 */
function makeResponse(text: string | null, toolCalls: ToolCall[]): LlmResponse {
  const raw: ChatCompletionMessageParam = { role: 'assistant', content: text };
  if (toolCalls.length > 0) {
    (raw as { tool_calls?: unknown[] }).tool_calls = toolCalls.map((c) => ({
      id: c.id,
      type: 'function',
      function: { name: c.name, arguments: c.rawArguments },
    }));
  }
  return { text, toolCalls, raw };
}

/**
 * 前 failN 次抛可重试错；第 failN+1 次成功返回预设响应（toolCall），
 * 此后的调用返回纯文字（无 toolCall）以正常终止循环 —— 模拟真实流程：
 * LLM 先发起工具调用，看到结果后再给文字总结收尾。覆盖验收 2、6。
 */
export class RetryThenSuccessClient implements LlmClient {
  private calls = 0;
  private toolCallsDelivered = false;
  constructor(
    private readonly failN: number,
    private readonly text: string | null,
    private readonly toolCalls: ToolCall[] = [],
    private readonly retry: RetryConfig = FAST_RETRY,
  ) {}

  async chat(
    _messages: ChatCompletionMessageParam[],
    _tools: ChatCompletionTool[],
    opts?: ChatOptions,
  ): Promise<LlmResponse> {
    return withRetry(
      async () => {
        this.calls++;
        // 仅首轮的可重试失败由 failN 控制；toolCall 投递后不再失败。
        if (!this.toolCallsDelivered && this.calls <= this.failN) {
          throw apiError(429);
        }
        if (!this.toolCallsDelivered && this.toolCalls.length > 0) {
          this.toolCallsDelivered = true;
          return makeResponse(this.text, this.toolCalls);
        }
        // 收尾：无 toolCall → 循环正常终止。
        return makeResponse(this.text ?? 'Done.', []);
      },
      this.retry,
      opts?.onRetry,
    );
  }

  /** LLM 请求被实际调用的总次数（用于断言重试只发生在 LLM 阶段）。 */
  get totalCalls(): number {
    return this.calls;
  }
}

/** 持续抛可重试错，重试耗尽后上抛。覆盖验收 3。 */
export class AlwaysRetryableClient implements LlmClient {
  constructor(private readonly retry: RetryConfig = FAST_RETRY) {}
  async chat(
    _messages: ChatCompletionMessageParam[],
    _tools: ChatCompletionTool[],
    opts?: ChatOptions,
  ): Promise<LlmResponse> {
    return withRetry(
      async () => {
        throw apiError(503);
      },
      this.retry,
      opts?.onRetry,
    );
  }
}

/** 抛 401，归 auth 类，应立即失败、不重试。覆盖验收 4。 */
export class AuthErrorClient implements LlmClient {
  calls = 0;
  constructor(private readonly retry: RetryConfig = FAST_RETRY) {}
  async chat(
    _messages: ChatCompletionMessageParam[],
    _tools: ChatCompletionTool[],
    opts?: ChatOptions,
  ): Promise<LlmResponse> {
    return withRetry(
      async () => {
        this.calls++;
        throw apiError(401);
      },
      this.retry,
      opts?.onRetry,
    );
  }
}

/** 抛超时（模拟 APIConnectionTimeoutError），归可重试类。覆盖验收 5。 */
export class TimeoutClient implements LlmClient {
  constructor(private readonly retry: RetryConfig = FAST_RETRY) {}
  async chat(
    _messages: ChatCompletionMessageParam[],
    _tools: ChatCompletionTool[],
    opts?: ChatOptions,
  ): Promise<LlmResponse> {
    return withRetry(
      async () => {
        throw new APIConnectionTimeoutError({ message: 'request timed out' });
      },
      this.retry,
      opts?.onRetry,
    );
  }
}

/**
 * 可控阻塞客户端（v0.0.5，NF-5.1）：chat 阻塞直到 signal 被 abort，
 * 然后抛 AbortError —— 模拟"流式请求进行中按 Ctrl+C"（验收 1）。
 * 集成测在该阻塞点手动 controller.abort()，等价于用户此刻按了 Ctrl+C。
 * 走真实 withRetry 路径，可断言取消不重试（NF-2.2）。
 */
export class BlockUntilAbortedClient implements LlmClient {
  /** chat 被实际调用的次数（断言取消不增加调用次数）。 */
  calls = 0;
  /** chat 进入阻塞时触发的回调（集成测据此知道"请求已发出，可以 abort 了"）。 */
  constructor(
    private readonly onBlocked?: () => void,
    private readonly retry: RetryConfig = FAST_RETRY,
  ) {}

  async chat(
    _messages: ChatCompletionMessageParam[],
    _tools: ChatCompletionTool[],
    opts?: ChatOptions,
  ): Promise<LlmResponse> {
    return withRetry(
      async () => {
        this.calls++;
        const signal = opts?.signal;
        if (signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        await new Promise<void>((_resolve, reject) => {
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
          signal?.addEventListener('abort', onAbort, { once: true });
          // 通知集成测：请求已进入阻塞，可以 abort 了。
          this.onBlocked?.();
        });
        // 永不正常返回（仅靠 abort 解除阻塞）。
        return makeResponse('unreachable', []);
      },
      this.retry,
      opts?.onRetry,
      opts?.signal,
    );
  }
}
