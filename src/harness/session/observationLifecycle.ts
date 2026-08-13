import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

/**
 * 页面观察的派生生命周期规则：同一观察对象出现新版本后，旧的大段渲染只保留失效索引。
 * 身份完全从已保存的浏览器调用重建，不新增持久字段，也不依赖当前进程的浏览器状态。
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
 * 从只读浏览器命令派生跨轮次稳定的观察身份。
 *
 * 身份只包含 verb、可选 subcommand 与 target；展示 flag 不参与，因此同一目标的
 * `snapshot -i` 和 `snapshot` 会互相 supersede。写命令或未知形状返回 `undefined`。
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
 * 在模型视图中用失效索引替换同一观察对象的非最新大段渲染。
 * 消息顺序与 tool-call 配对保持不变；短结果和写操作结果属于历史事实，不参与折叠。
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
 * 保守解析持久化的浏览器 argv 协议。
 * 非法 JSON、空命令或非字符串参数返回 `undefined`，使无法确认身份的结果保持原样。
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
  }
  return undefined;
}
