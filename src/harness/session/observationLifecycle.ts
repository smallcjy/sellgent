import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

/**
 * Observation lifecycle: replace an older rendering of the same page object
 * once a newer rendering is available. Identity is derived from the saved tool
 * call, so the rule neither writes new session data nor needs a browser cursor.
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
 * The stable identity of a page rendering: verb, optional subcommand, target.
 * Flags deliberately do not participate, so `snapshot -i` and `snapshot`
 * share one identity. Returns undefined when the command is not collapsible.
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
 * Replace non-latest, large renderings with index lines without changing the
 * message sequence or tool-call pairing. Write results remain historical facts.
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
 * Parse the browser command contract without throwing. Failure preserves the
 * source message rather than risking removal of an unknown observation.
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
    // Invalid tool JSON is kept intact.
  }
  return undefined;
}
