import type { ChooseSpec } from '../gate/gate.js';

export type ParsedBrowserCall =
  | { ok: true; command: string[]; purpose: string }
  | { ok: false; message: string };

/**
 * 解析模型提供的 browser 线协议。坏 JSON 或非字符串 argv 只回写错误，不进入 Channel；
 * purpose 缺失时使用命令文本作为可审计说明。
 */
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

/** 解析 knowledge 调用的文档名；参数不可用时返回空串。 */
export function parseKnowledgeCall(raw: string): string {
  try {
    const args = JSON.parse(raw || '{}') as { name?: unknown };
    return typeof args.name === 'string' && args.name.trim() ? args.name.trim() : '';
  } catch {
    return '';
  }
}

/** 解析 retrieve_evidence 调用的语义需求；参数不可用时返回空串。 */
export function parseRetrieveEvidenceCall(raw: string): string {
  try {
    const args = JSON.parse(raw || '{}') as { query?: unknown };
    return typeof args.query === 'string' && args.query.trim() ? args.query.trim() : '';
  } catch {
    return '';
  }
}

/** 输入契约由 Capability schema 持有；Kernel 只识别可选的 purpose。 */
export function capabilityPurpose(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  const purpose = (input as { purpose?: unknown }).purpose;
  return typeof purpose === 'string' && purpose.trim() ? purpose.trim() : '';
}

/**
 * 解析模型的回合终止声明。协议损坏时安全收敛为 done 与通用摘要，避免把解析故障误报成
 * 任务阻塞；该结果只结束当前 Agent 回合，不代表浏览器副作用已验证。
 */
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

/**
 * 解析至少两条命令组成的批量调用。这里只验证线协议形状，读写分类、确认与部分失败语义
 * 仍由 Gate 的批量执行边界负责。
 */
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

/** 解析受控下拉选择协议；trigger、option 与可选确认目标会在 Gate 内重新感知后执行。 */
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
