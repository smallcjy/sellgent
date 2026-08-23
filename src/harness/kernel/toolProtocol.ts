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
