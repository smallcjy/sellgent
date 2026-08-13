import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';

/**
 * 为上下文 packing 提供跨模型的保守 token 估算与协议安全的回合切分。
 *
 * 估算只用于决定本轮携带哪些完整语义单元，不作为计费值。字符折算避免绑定单一厂商
 * tokenizer，并通过统一安全余量降低真实上下文溢出的概率。
 */

/** 未配置模型特定比例时采用的保守字符/token 默认值。 */
export const DEFAULT_CHARS_PER_TOKEN = 4;

/**
 * 对字符折算结果上浮三分之一；估算偏高只会更早裁剪，偏低则可能使请求超过模型窗口。
 */
export const SAFETY_PADDING = 4 / 3;

/** 单一模型请求内必须保持一致的字符折算配置。 */
export interface EstimateOptions {
  charsPerToken: number;
}

/** 把已知字符量转换为带安全余量的 token 估算值。 */
function paddedTokens(chars: number, opts: EstimateOptions): number {
  const perToken = opts.charsPerToken > 0 ? opts.charsPerToken : DEFAULT_CHARS_PER_TOKEN;
  return Math.ceil((chars / perToken) * SAFETY_PADDING);
}

/** 序列化完整协议对象，确保 role、call id、工具名和参数都计入预算。 */
function messageChars(m: ChatCompletionMessageParam): number {
  return JSON.stringify(m).length;
}

/**
 * 按统一字符折算和安全余量估算一段完整消息协议的 token 成本。
 */
export function estimateTokens(
  messages: ChatCompletionMessageParam[],
  opts: EstimateOptions = { charsPerToken: DEFAULT_CHARS_PER_TOKEN },
): number {
  const chars = messages.reduce((sum, m) => sum + messageChars(m), 0);
  return paddedTokens(chars, opts);
}

/** 估算随消息一并发送的完整工具 schema 成本。 */
export function estimateToolTokens(
  tools: readonly ChatCompletionTool[],
  opts: EstimateOptions = { charsPerToken: DEFAULT_CHARS_PER_TOKEN },
): number {
  return paddedTokens(JSON.stringify(tools).length, opts);
}

/** 以消息协议与工具 schema 之和计算模型请求的统一预算口径。 */
export function estimateRequestTokens(
  messages: ChatCompletionMessageParam[],
  tools: readonly ChatCompletionTool[],
  opts: EstimateOptions = { charsPerToken: DEFAULT_CHARS_PER_TOKEN },
): number {
  return estimateTokens(messages, opts) + estimateToolTokens(tools, opts);
}

/**
 * 将全量历史按用户消息切成不可再分的协议回合。
 *
 * 每个回合包含一个 user 消息及下一个 user 消息前的全部 assistant/tool 往返；system
 * 由调用方单独保留。首个用户消息前的孤立 assistant/tool 消息无法配对，会被安全忽略。
 */
export function splitTurns(
  full: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[][] {
  const turns: ChatCompletionMessageParam[][] = [];
  for (const m of full) {
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      turns.push([m]);
    } else if (turns.length > 0) {
      turns[turns.length - 1].push(m);
    }
  }
  return turns.filter((t) => t.length > 0);
}
