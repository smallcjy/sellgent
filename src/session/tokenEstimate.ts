import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';

/**
 * token 估算与回合切分 —— 纯函数，服务于「按 token 预算裁剪发往 LLM 的视图」。
 *
 * 裁剪是「这一轮发多少给模型」的粗粒度决策，不是计费——粗略字符折算足矣，
 * 不引精确 tokenizer（跨厂商 tokenizer 本就不一致，没必要为估算精确到字节）。
 */

/** 字符折算系数默认值（约 4 字符 / token，仿 OpenHarness / openclaw）。 */
export const DEFAULT_CHARS_PER_TOKEN = 4;

/**
 * 安全余量系数：估算值上浮 33%（仿 OpenHarness TOKEN_ESTIMATION_PADDING = 4/3）。
 * 字符折算偏乐观会导致裁剪触发偏晚、突破真实窗口；保守高估更安全。
 */
export const SAFETY_PADDING = 4 / 3;

/** 估算参数（系数可配，见 config.ts；本版只实现字符折算一种估算）。 */
export interface EstimateOptions {
  charsPerToken: number;
}

/**
 * 单条消息的字符量：content 文本 + tool_calls 的参数 JSON。
 * 覆盖 tool_calls：写批场景 assistant 的 tool_calls 参数不小，漏算会显著低估。
 */
function paddedTokens(chars: number, opts: EstimateOptions): number {
  const perToken = opts.charsPerToken > 0 ? opts.charsPerToken : DEFAULT_CHARS_PER_TOKEN;
  return Math.ceil((chars / perToken) * SAFETY_PADDING);
}

function messageChars(m: ChatCompletionMessageParam): number {
  // Serialize the complete protocol object rather than content alone. Role,
  // tool_call_id, names, and tool-call arguments all consume input tokens.
  return JSON.stringify(m).length;
}

/**
 * 粗略估算一段消息序列的 token 量（字符折算 × 安全余量）。
 * @param opts 折算系数，缺省用 DEFAULT_CHARS_PER_TOKEN。
 */
export function estimateTokens(
  messages: ChatCompletionMessageParam[],
  opts: EstimateOptions = { charsPerToken: DEFAULT_CHARS_PER_TOKEN },
): number {
  const chars = messages.reduce((sum, m) => sum + messageChars(m), 0);
  return paddedTokens(chars, opts);
}

/** Conservative cost of the tool definitions sent beside the messages. */
export function estimateToolTokens(
  tools: readonly ChatCompletionTool[],
  opts: EstimateOptions = { charsPerToken: DEFAULT_CHARS_PER_TOKEN },
): number {
  return paddedTokens(JSON.stringify(tools).length, opts);
}

/** The one budget number that matters: everything in the model request. */
export function estimateRequestTokens(
  messages: ChatCompletionMessageParam[],
  tools: readonly ChatCompletionTool[],
  opts: EstimateOptions = { charsPerToken: DEFAULT_CHARS_PER_TOKEN },
): number {
  return estimateTokens(messages, opts) + estimateToolTokens(tools, opts);
}

/**
 * 把全量历史切成「回合」数组。
 * 一个回合 = 一个 user 消息到下一个 user 消息之间的全部消息（含多轮工具往返）。
 * system 不计入任何回合（由 viewForLlm 单独永久保留）。
 *
 * 以回合为最小单元，保证一个回合内 assistant 的 tool_calls 与其 tool 结果消息
 * 整段保留或整段丢弃，永不被拆散。
 */
export function splitTurns(
  full: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[][] {
  const turns: ChatCompletionMessageParam[][] = [];
  for (const m of full) {
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      turns.push([m]); // 新回合起点
    } else if (turns.length > 0) {
      turns[turns.length - 1].push(m); // 归入当前回合（assistant / tool）
    }
    // 注意：若历史以非 user 消息开头（异常恢复），在出现首个 user 前的 assistant/tool
    // 消息会被忽略——它们必然是不成对的孤儿，丢弃是安全方向。
  }
  return turns.filter((t) => t.length > 0);
}
