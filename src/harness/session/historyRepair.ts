import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { splitTurns } from './tokenEstimate.js';

/**
 * 修复旧版本可能落盘的中断 tool call。
 *
 * tool 消息必须紧跟发起它的 assistant 消息；将已有结果移回对应位置，并为缺失结果
 * 补入失败消息，可在不丢弃后续用户消息的前提下恢复合法协议序列。
 */
export function repairToolCallPairs(
  messages: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] {
  const results = new Map<string, ChatCompletionMessageParam>();
  for (const message of messages) {
    if (message.role === 'tool' && 'tool_call_id' in message && !results.has(message.tool_call_id)) {
      results.set(message.tool_call_id, message);
    }
  }

  const used = new Set<string>();
  const repaired: ChatCompletionMessageParam[] = [];
  for (const message of messages) {
    if (message.role === 'tool' && 'tool_call_id' in message) {
      // tool 结果统一在对应 assistant 后写入，原位置不再保留。
      continue;
    }
    repaired.push(message);
    if (message.role !== 'assistant' || !('tool_calls' in message) || !message.tool_calls) continue;
    for (const call of message.tool_calls) {
      const result = results.get(call.id);
      if (result && !used.has(call.id)) {
        repaired.push(result);
        used.add(call.id);
      } else {
        repaired.push({
          role: 'tool',
          tool_call_id: call.id,
          content:
            'This tool call did not complete because an earlier turn stopped unexpectedly. Inspect the current page before deciding what to do next.',
        });
      }
    }
  }
  return repaired;
}
/**
 * 丢弃尾部「不成对」的回合。
 *
 * 逐行 parse 已把半截最后一行跳过；但若崩溃发生在「assistant 发了 tool_calls、
 * tool 结果还没全写完」之间，恢复出的尾部会是不成对回合（缺对应 tool 结果），
 * 直接发 LLM 会被 API 拒。故按回合校验：尾部回合若有 tool_call 缺对应结果，整回合丢弃
 * （按回合、不拆，从源头杜绝拆对）。
 */
export function dropTrailingIncompleteTurn(
  msgs: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] {
  const systemMsgs = msgs.filter((m) => m.role === 'system');
  const turns = splitTurns(msgs);

  while (turns.length > 0) {
    const last = turns[turns.length - 1];
    const needIds = new Set<string>();
    for (const m of last) {
      if (m.role === 'assistant' && 'tool_calls' in m && m.tool_calls) {
        for (const tc of m.tool_calls) needIds.add(tc.id);
      }
    }
    const haveIds = new Set<string>();
    for (const m of last) {
      if (m.role === 'tool' && 'tool_call_id' in m) {
        haveIds.add(m.tool_call_id);
      }
    }
    const complete = [...needIds].every((id) => haveIds.has(id));
    if (complete) break;
    turns.pop(); // 尾部回合不成对 → 整段丢
  }

  return [...systemMsgs, ...turns.flat()];
}
