import type { ChooseSpec } from '../gate/gate.js';

export type ParsedBrowserCall =
  | { ok: true; command: string[]; purpose: string }
  | { ok: false; message: string };

export function parseBrowserCall(raw: string): ParsedBrowserCall {
  let args: unknown;
  try {
    args = JSON.parse(raw || '{}');
  } catch {
    return { ok: false, message: 'Those arguments were not valid JSON. Send them again.' };
  }
  const command = (args as { command?: unknown }).command;
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    !command.every((part): part is string => typeof part === 'string')
  ) {
    return {
      ok: false,
      message:
        '"command" must be a non-empty array of strings, e.g. ["snapshot","-i"].',
    };
  }
  const purpose = (args as { purpose?: unknown }).purpose;
  return {
    ok: true,
    command,
    purpose: typeof purpose === 'string' && purpose.trim() ? purpose.trim() : command.join(' '),
  };
}

/** The document name from a `knowledge` call, or '' when it is unusable. */
export function parseKnowledgeCall(raw: string): string {
  try {
    const args = JSON.parse(raw || '{}') as { name?: unknown };
    return typeof args.name === 'string' && args.name.trim() ? args.name.trim() : '';
  } catch {
    return '';
  }
}

/** The semantic need from a `retrieve_evidence` call, or '' when unusable. */
export function parseRetrieveEvidenceCall(raw: string): string {
  try {
    const args = JSON.parse(raw || '{}') as { query?: unknown };
    return typeof args.query === 'string' && args.query.trim() ? args.query.trim() : '';
  } catch {
    return '';
  }
}

/** Capability schemas own their inputs; the kernel recognizes only an optional purpose. */
export function capabilityPurpose(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  const purpose = (input as { purpose?: unknown }).purpose;
  return typeof purpose === 'string' && purpose.trim() ? purpose.trim() : '';
}

export function parseFinish(raw: string): { outcome: 'done' | 'blocked'; summary: string } {
  try {
    const args = JSON.parse(raw || '{}') as { outcome?: unknown; summary?: unknown };
    return {
      outcome: args.outcome === 'blocked' ? 'blocked' : 'done',
      summary:
        typeof args.summary === 'string' && args.summary.trim()
          ? args.summary.trim()
          : 'The turn finished without a summary.',
    };
  } catch {
    return { outcome: 'done', summary: 'The turn finished without a summary.' };
  }
}

export type ParsedBrowserBatchCall =
  | { ok: true; commands: ReadonlyArray<readonly string[]>; purpose?: string }
  | { ok: false; message: string };

export function parseBrowserBatchCall(raw: string): ParsedBrowserBatchCall {
  let args: unknown;
  try {
    args = JSON.parse(raw || '{}');
  } catch {
    return { ok: false, message: 'Those arguments were not valid JSON. Send them again.' };
  }

  const commands = (args as { commands?: unknown }).commands;
  if (!Array.isArray(commands) || commands.length < 2) {
    return {
      ok: false,
      message: '"commands" must be an array of at least 2 commands.',
    };
  }

  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i];
    if (
      !Array.isArray(cmd) ||
      cmd.length === 0 ||
      !cmd.every((part): part is string => typeof part === 'string')
    ) {
      return {
        ok: false,
        message: `Command at index ${i} is not a valid array of strings.`,
      };
    }
  }

  const purpose = (args as { purpose?: unknown }).purpose;
  return {
    ok: true,
    commands: commands as ReadonlyArray<readonly string[]>,
    ...(typeof purpose === 'string' && purpose.trim() ? { purpose: purpose.trim() } : {}),
  };
}

export type ParsedBrowserChooseCall =
  | { ok: true; spec: ChooseSpec; purpose?: string }
  | { ok: false; message: string };

export function parseBrowserChooseCall(raw: string): ParsedBrowserChooseCall {
  let args: unknown;
  try {
    args = JSON.parse(raw || '{}');
  } catch {
    return { ok: false, message: 'Those arguments were not valid JSON. Send them again.' };
  }

  const trigger = (args as { trigger?: unknown }).trigger;
  if (typeof trigger !== 'string' || !trigger.trim()) {
    return {
      ok: false,
      message: '"trigger" must be the dropdown\'s ref from a snapshot, e.g. "@e56".',
    };
  }

  const option = (args as { option?: unknown }).option;
  if (typeof option !== 'string' || !option.trim()) {
    return {
      ok: false,
      message: '"option" must be the visible text of the option to choose, e.g. "普货".',
    };
  }

  const confirm = (args as { confirm?: unknown }).confirm;
  const spec: ChooseSpec = {
    trigger: trigger.trim(),
    option: option.trim(),
    ...(typeof confirm === 'string' && confirm.trim() ? { confirm: confirm.trim() } : {}),
  };

  const purpose = (args as { purpose?: unknown }).purpose;
  return {
    ok: true,
    spec,
    ...(typeof purpose === 'string' && purpose.trim() ? { purpose: purpose.trim() } : {}),
  };
}
