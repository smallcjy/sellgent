import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

/**
 * 页面观察生命周期：同一页面对象有新版本后，用索引行替代其旧的大段渲染。
 * 身份从已保存的工具调用中派生，因此无需写入额外会话数据，也不依赖当前浏览器游标。
 */

const COLLAPSIBLE_SHAPES: ReadonlyArray<{ verb: string; sub?: string }> = [
  { verb: 'snapshot' },
  { verb: 'read' },
  { verb: 'diff', sub: 'snapshot' },
  { verb: 'get', sub: 'text' },
  { verb: 'get', sub: 'html' },
  { verb: 'get', sub: 'value' },
];

const COLLAPSE_MIN_CHARS = 400;

/**
 * 页面渲染的稳定身份由 verb、可选 subcommand 和 target 组成。flag 故意不参与，
 * 因而 `snapshot -i` 与 `snapshot` 属于同一观察；不可折叠时返回 undefined。
 */
export function observationKey(argv: readonly string[]): string | undefined {
  const verb = argv[0]?.toLowerCase();
  if (!verb) return undefined;

  const words = argv.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
  const shape = COLLAPSIBLE_SHAPES.find(
    (s) => s.verb === verb && (s.sub === undefined || s.sub === words[1]),
  );
  if (!shape) return undefined;

  const target = shape.sub ? words.slice(2) : words.slice(1);
  return [shape.verb, ...(shape.sub ? [shape.sub] : []), ...target].join(' ');
}

function collapsedLine(
  argv: readonly string[],
  originalChars: number,
  supersededBy: number,
): string {
  return (
    `[superseded observation: \`${argv.join(' ')}\` — ${originalChars} chars, ` +
    `re-observed later in this session (round ${supersededBy}). ` +
    `Its element refs are no longer valid; use the latest observation instead.]`
  );
}

/**
 * 用索引行替换非最新的大段渲染，但不改变消息顺序或 tool-call 配对；写入结果属于
 * 历史事实，永不参与折叠。
 */
export function collapseSupersededObservations(
  messages: ChatCompletionMessageParam[],
): { messages: ChatCompletionMessageParam[]; collapsed: number } {
  const argvById = new Map<string, readonly string[]>();
  const roundById = new Map<string, number>();
  let round = 0;

  for (const message of messages) {
    if (message.role === 'user') round++;
    if (message.role !== 'assistant' || !('tool_calls' in message) || !message.tool_calls) continue;
    for (const call of message.tool_calls) {
      if (call.type !== 'function') continue;
      const argv = parseCommandArgv(call.function.arguments);
      if (!argv) continue;
      argvById.set(call.id, argv);
      roundById.set(call.id, round);
    }
  }

  const latestOfKey = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'tool' || !('tool_call_id' in message)) continue;
    const argv = argvById.get(message.tool_call_id);
    if (!argv) continue;
    const key = observationKey(argv);
    if (key) latestOfKey.set(key, message.tool_call_id);
  }

  let collapsed = 0;
  const out = messages.map((message) => {
    if (message.role !== 'tool' || !('tool_call_id' in message)) return message;
    const argv = argvById.get(message.tool_call_id);
    if (!argv) return message;
    const key = observationKey(argv);
    if (!key || latestOfKey.get(key) === message.tool_call_id) return message;

    const content = typeof message.content === 'string' ? message.content : '';
    if (content.length < COLLAPSE_MIN_CHARS) return message;

    collapsed++;
    const supersededBy = roundById.get(latestOfKey.get(key)!) ?? 0;
    return { ...message, content: collapsedLine(argv, content.length, supersededBy) };
  });

  return { messages: out, collapsed };
}

/**
 * 无异常地解析浏览器命令契约；解析失败时保留原消息，避免误删无法识别的观察。
 */
export function parseCommandArgv(raw: string): readonly string[] | undefined {
  try {
    const args = JSON.parse(raw || '{}') as { command?: unknown };
    const command = args.command;
    if (
      Array.isArray(command)
      && command.length > 0
      && command.every((part): part is string => typeof part === 'string')
    ) {
      return command;
    }
  } catch {
    // 非法工具 JSON 原样保留，采取保守方向。
  }
  return undefined;
}
