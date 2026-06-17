import type {
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions';

/** 对话历史管理 —— messages 累积（本版会话短，累积完整历史即可）。 */
export class History {
  private messages: ChatCompletionMessageParam[] = [];

  constructor(systemPrompt: string) {
    this.messages.push({ role: 'system', content: systemPrompt });
  }

  addUser(content: string): void {
    this.messages.push({ role: 'user', content });
  }

  /** 追加 LLM 返回的原始 assistant message（含 tool_calls）。 */
  addAssistant(message: ChatCompletionMessageParam): void {
    this.messages.push(message);
  }

  /** 追加工具结果，对应某次 tool_call。 */
  addToolResult(toolCallId: string, content: string): void {
    this.messages.push({
      role: 'tool',
      tool_call_id: toolCallId,
      content,
    });
  }

  all(): ChatCompletionMessageParam[] {
    return this.messages;
  }
}
