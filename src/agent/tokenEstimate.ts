import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

/**
 * token 估算与回合切分 —— 纯函数，服务于「按 token 预算裁剪发往 LLM 的视图」（v0.0.4）。
 *
 * 设计取舍（实现计划 §4.2，依据 v0.0.4_context_persistence_study.md）：
 * 裁剪是「这一轮发多少给模型」的粗粒度决策，不是计费——粗略字符折算足矣，
 * 不引精确 tokenizer（NF-7.2 最小依赖；跨厂商 tokenizer 本就不一致）。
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
 * 覆盖 tool_calls：写批场景 assistant 的 tool_calls 参数不小，漏算会显著低估
 * （仿 openclaw 按内容类型累加）。
 */
function messageChars(m: ChatCompletionMessageParam): number {
  let chars =
    typeof m.content === 'string'
      ? m.content.length
      : JSON.stringify(m.content ?? '').length;
  if ('tool_calls' in m && m.tool_calls) {
    chars += JSON.stringify(m.tool_calls).length;
  }
  return chars;
}

/**
 * 粗略估算一段消息序列的 token 量（字符折算 × 安全余量，NF-7.2）。
 * @param opts 折算系数，缺省用 DEFAULT_CHARS_PER_TOKEN。
 */
export function estimateTokens(
  messages: ChatCompletionMessageParam[],
  opts: EstimateOptions = { charsPerToken: DEFAULT_CHARS_PER_TOKEN },
): number {
  const perToken = opts.charsPerToken > 0 ? opts.charsPerToken : DEFAULT_CHARS_PER_TOKEN;
  const chars = messages.reduce((sum, m) => sum + messageChars(m), 0);
  return Math.ceil((chars / perToken) * SAFETY_PADDING);
}

/**
 * 把全量历史切成「回合」数组（实现计划 §4.2）。
 * 一个回合 = 一个 user 消息到下一个 user 消息之间的全部消息（含多轮工具往返）。
 * system 不计入任何回合（由 viewForLlm 单独永久保留）。
 *
 * 以回合为最小单元，保证一个回合内 assistant 的 tool_calls 与其 tool 结果消息
 * 整段保留或整段丢弃，永不被拆散（不变量 2，NF-1.2）。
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
    // 消息会被忽略——它们必然是不成对的孤儿，丢弃是安全方向（NF-2.2）。
  }
  return turns.filter((t) => t.length > 0);
}
