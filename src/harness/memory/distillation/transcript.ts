import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { splitTurns, estimateTokens } from '../../session/tokenEstimate.js';
import { BROWSER_TOOL_NAME, KNOWLEDGE_TOOL_NAME } from '../../kernel/tools.js';
import { originOf } from '../retrieval/controller.js';

/**
 * 将完整会话压缩为模板蒸馏材料。保留用户原话、命令的语义 purpose 和工具结果首行，
 * 丢弃大体积页面 snapshot 与 assistant 自述；错误结果刻意保留，用于提取已知坑点。
 * 教学跨越多个回合，因此不能只取 Kernel 当前轮的 trajectory。
 */

/** 可直接交给蒸馏器的压缩会话。 */
export interface CompressedTranscript {
  /** 每个事件一行的会话文本。 */
  text: string;
  /** 主要工作发生的 origin；无法判断时为空串。 */
  origin: string;
  /** 会话中读取的知识文档，按首次使用顺序。 */
  knowledgeUsed: string[];
  /** 会话中实际 dispatch 过操作的 Capability ID。 */
  capabilitiesUsed: string[];
  /** 为满足预算从开头丢弃的回合数。 */
  droppedTurns: number;
  /** text 中保留的回合数。 */
  turnCount: number;
}

export interface CompressOptions {
  /**
   * transcript token 上限；缺失或为零表示不限。通常使用上下文预算的一半，为蒸馏 Prompt
   * 和模型输出保留空间。
   */
  budget?: number;
  charsPerToken?: number;
}

/** 不值得占用 transcript 行的无信息工具结果。 */
const NOISE = /^(✓\s*Done|acknowledged)\.?$/i;

/** 工具结果首行最多保留的字符数。 */
const RESULT_CHARS = 70;

/**
 * 将会话压缩为蒸馏材料。该过程是无 I/O、时钟和 LLM 的纯函数，因此浏览器结束后仍能
 * 从旧会话确定性生成材料。
 */
export function compressTranscript(
  messages: readonly ChatCompletionMessageParam[],
  opts: CompressOptions = {},
): CompressedTranscript {
  const turns = splitTurns([...messages]);
  const charsPerToken = opts.charsPerToken ?? 4;
  const budget = opts.budget ?? 0;

  // 超预算时按整回合从开头淘汰，优先移除问候和准备过程；最后一轮永不丢弃，
  // 因为空 transcript 比超预算更不可用。
  let start = 0;
  if (budget > 0) {
    while (start < turns.length - 1) {
      const text = render(turns.slice(start));
      const cost = estimateTokens([{ role: 'system', content: text }], { charsPerToken });
      if (cost <= budget) break;
      start++;
    }
  }

  const kept = turns.slice(start);

  return {
    text: render(kept),
    origin: dominantOrigin(kept),
    knowledgeUsed: knowledgeRead(kept),
    capabilitiesUsed: capabilityUse(kept),
    droppedTurns: start,
    turnCount: kept.length,
  };
}

/** 每个事件一行：用户原话、尝试内容与返回结果。 */
function render(turns: readonly ChatCompletionMessageParam[][]): string {
  const lines: string[] = [];

  for (const turn of turns) {
    for (const m of turn) {
      if (m.role === 'user') {
        const content = typeof m.content === 'string' ? m.content : '';
        // 消息内换行转为分隔符，使一条用户消息在 transcript 中仍保持一个可辨识块。
        lines.push('', `[USER] ${content.trim().replace(/\n+/g, ' / ')}`);
        continue;
      }

      if (m.role === 'assistant' && 'tool_calls' in m && m.tool_calls) {
        for (const call of m.tool_calls) {
          if (!('function' in call)) continue;
          const { name, arguments: args } = call.function;

          if (name === BROWSER_TOOL_NAME) {
            const parsed = safeParse(args);
            const purpose = typeof parsed?.purpose === 'string' ? parsed.purpose : '';
            const command = Array.isArray(parsed?.command) ? parsed.command : [];
            const verb = typeof command[0] === 'string' ? command[0] : '?';
            // 非法调用仍保留一行；无法解析后重试本身可能是需要蒸馏的坑点。
            lines.push(`  · ${purpose || '(no purpose given)'}   [${verb}]`);
          } else if (name === KNOWLEDGE_TOOL_NAME) {
            const parsed = safeParse(args);
            const doc = typeof parsed?.name === 'string' ? parsed.name : '';
            lines.push(`  · [read knowledge document] ${doc}`);
          }
        }
        continue;
      }

      if (m.role === 'tool') {
        const line = firstLine(m.content);
        if (line) lines.push(`      → ${line}`);
      }
    }
  }

  return lines.join('\n').trim();
}

/**
 * 提取工具结果中有信息量的首行。页面 snapshot 按浏览器边界标记识别并丢弃，
 * 而不是按大小猜测，因此短 snapshot 也不会混入。
 */
function firstLine(content: unknown): string {
  if (typeof content !== 'string') return '';
  const trimmed = content.replace(/^\[sellgent-capability:\s*[^\]\s]+\]\s*\n?/, '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('--- AGENT_BROWSER_PAGE_CONTENT')) return '';

  const first = trimmed.split('\n')[0]!.trim();
  if (!first || NOISE.test(first)) return '';

  return first.length > RESULT_CHARS ? `${first.slice(0, RESULT_CHARS)}…` : first;
}

/** Capability 来源由 Kernel 在 dispatch 时记录，不能从模型文本推断。 */
function capabilityUse(turns: readonly ChatCompletionMessageParam[][]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const turn of turns) {
    for (const message of turn) {
      if (message.role !== 'tool' || typeof message.content !== 'string') continue;
      const match = /^\[sellgent-capability:\s*([^\]\s]+)\]/.exec(message.content);
      const id = match?.[1];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * 会话实际工作的 origin。按出现频率而非最后一次出现选择，避免登录跳转或结束前偶发读取
 * 覆盖主要工作页面。兼容页面内容头的 origin= 标记和 get url 返回的裸 URL。
 */
function dominantOrigin(turns: readonly ChatCompletionMessageParam[][]): string {
  const counts = new Map<string, number>();

  const bump = (raw: string): void => {
    const origin = originOf(raw);
    if (!origin) return;
    counts.set(origin, (counts.get(origin) ?? 0) + 1);
  };

  for (const turn of turns) {
    for (const m of turn) {
      if (m.role !== 'tool' || typeof m.content !== 'string') continue;
      const marker = /origin=(\S+)/.exec(m.content);
      if (marker) {
        bump(marker[1]!);
        continue;
      }
      const url = /^https?:\/\/\S+/.exec(m.content.trim());
      if (url) bump(url[0]);
    }
  }

  let best = '';
  let most = 0;
  for (const [origin, count] of counts) {
    if (count > most) {
      best = origin;
      most = count;
    }
  }
  return best;
}

/**
 * 会话中实际读取的知识文档，按首次使用顺序；不从磁盘现存文件推断，只有在本次成功运行中
 * 真正使用过的文档才能进入模板。
 */
function knowledgeRead(turns: readonly ChatCompletionMessageParam[][]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];

  for (const turn of turns) {
    for (const m of turn) {
      if (m.role !== 'assistant' || !('tool_calls' in m) || !m.tool_calls) continue;
      for (const call of m.tool_calls) {
        if (!('function' in call) || call.function.name !== KNOWLEDGE_TOOL_NAME) continue;
        const parsed = safeParse(call.function.arguments);
        const name = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
      }
    }
  }

  return names;
}

/** 将工具参数解析为对象；非法调用返回 undefined，并作为真实轨迹事实保留。 */
function safeParse(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
