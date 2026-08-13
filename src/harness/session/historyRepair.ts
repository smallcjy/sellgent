import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { splitTurns } from './tokenEstimate.js';

/**
 * 将旧会话中的 tool result 重新放到发起它的 assistant 消息之后，并补齐缺失结果。
 *
 * Chat API 要求 assistant tool call 按声明顺序紧邻对应结果。补入的失败结果明确要求
 * 下一轮重新观察页面，避免把中断期间未知的副作用误判为未执行；后续完整回合会保留。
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
 * 丢弃恢复历史末尾所有包含未回答 tool call 的完整回合。
 *
 * JSONL 半写入可能留下语法合法但协议不完整的末尾。恢复边界按回合而非单条消息裁剪，
 * 因而不会把 assistant tool call 与已有结果拆开；更早的完整回合和 system 消息原样保留。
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
    turns.pop();
  }

  return [...systemMsgs, ...turns.flat()];
}
