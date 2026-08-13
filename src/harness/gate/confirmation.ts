import type { SensitivityVerdict } from './sensitivity.js';
import { describeSensitivity } from './sensitivity.js';
import { visibleWidth, bold, dim, yellow, gray, cyan, glyph } from '../../cli/style.js';

/** Gate 在询问用户前掌握的待写入意图。 */
export interface WriteIntent {
  /** agent-browser 子命令，例如 fill 或 click。 */
  verb: string;
  /** 子命令的全部参数。 */
  args: readonly string[];
  /** 可用时提供目标元素的人类可读描述。 */
  targetLabel?: string;
  /** 批量卡可按该可见字段名折叠重复表格值。 */
  groupLabel?: string;
  /** 写入前从页面观察到的值。 */
  before: unknown;
  /** 计划写入的值；click 等非赋值操作为 undefined。 */
  after?: unknown;
  /**
   * 模型对“做什么、为什么”的单行说明。确认卡是唯一询问位置，因此必须展示语义目的，
   * 不能让非程序员根据 fill、ref 等底层参数猜测自己正在批准什么。
   */
  purpose?: string;
  /** 普通或敏感及其原因，用于决定确认强度。 */
  sensitivity?: SensitivityVerdict;
}

/** 用户批准操作所需的确认强度。 */
export type ConfirmStrength = 'confirm' | 'strong';

/**
 * 强确认要求完整输入的单词。单个按键容易形成肌肉记忆；完整输入迫使用户阅读付款、
 * 删除和 credential 等高风险操作的确认内容。
 */
export const STRONG_CONFIRM_WORD = 'confirm';

export type ConfirmationResult =
  | { decision: 'approved' }
  /**
   * correction 保存用户未批准时输入的新指令，例如“不是 Pro，改标准版”。确认卡替代了
   * 一次自然语言交互，不能丢弃该信息并迫使用户重复表达。
   */
  | { decision: 'rejected'; correction?: string };

/**
 * 读取用户的一次行内回答。实现由运行时注入，因为 CLI 已以 raw mode 独占 stdin，
 * Gate 不能创建第二个读取器。空串表示 Ctrl+C、EOF 或直接回车，三者均不是批准。
 */
export type AskFn = (prompt: string) => Promise<string>;

/**
 * 展示确认卡并等待回答。普通写入只接受 y，敏感写入只接受完整确认词，其余均拒绝。
 * 不设置自动超时批准；涉及用户账号的决定不能由计时器代答，Ctrl+C 可取消。
 */
export async function askConfirmation(
  intent: WriteIntent,
  ask: AskFn,
  strength: ConfirmStrength = 'confirm',
): Promise<ConfirmationResult> {
  process.stdout.write('\n' + renderCard(intent, strength) + '\n');

  const sensitive = strength === 'strong';
  const promptIcon = sensitive ? yellow(glyph.warn + ' ') : dim(glyph.prompt + ' ');

  const answer = (
    await ask(
      sensitive
        ? `  ${promptIcon}Type "${STRONG_CONFIRM_WORD}" to proceed: `
        : `  ${promptIcon}Approve? [y/N] `,
    )
  ).trim();

  const approved =
    strength === 'strong'
      ? answer.toLowerCase() === STRONG_CONFIRM_WORD
      : answer.toLowerCase() === 'y';

  if (approved) {
    process.stdout.write(dim('  Approved.\n'));
    return { decision: 'approved' };
  }

  process.stdout.write(dim('  Not approved.\n'));

  const correction = isCorrection(answer, strength) ? answer : undefined;
  return { decision: 'rejected', ...(correction ? { correction } : {}) };
}

/**
 * 用一张卡确认 N 个写入：“合并询问，不合并绑定”。一次人工决定覆盖整批，但每项仍有
 * 独立 credential、before/after 和回读。任一敏感项会把整批提升为强确认。
 */
export async function askBatchConfirmation(
  intents: readonly WriteIntent[],
  purpose: string | undefined,
  ask: AskFn,
  strength: ConfirmStrength,
): Promise<ConfirmationResult> {
  process.stdout.write('\n' + renderBatchCard(intents, purpose, strength) + '\n');

  const sensitive = strength === 'strong';
  const promptIcon = sensitive ? yellow(glyph.warn + ' ') : dim(glyph.prompt + ' ');

  const answer = (
    await ask(
      sensitive
        ? `  ${promptIcon}Type "${STRONG_CONFIRM_WORD}" to proceed with all ${intents.length}: `
        : `  ${promptIcon}Approve all ${intents.length}? [y/N] `,
    )
  ).trim();

  const approved =
    strength === 'strong'
      ? answer.toLowerCase() === STRONG_CONFIRM_WORD
      : answer.toLowerCase() === 'y';

  if (approved) {
    process.stdout.write(dim('  Approved.\n'));
    return { decision: 'approved' };
  }

  process.stdout.write(dim('  Not approved.\n'));

  const correction = isCorrection(answer, strength) ? answer : undefined;
  return { decision: 'rejected', ...(correction ? { correction } : {}) };
}

/** 简短否定词只表示拒绝，具有内容的句子才作为纠正指令。 */
function isCorrection(answer: string, strength: ConfirmStrength): boolean {
  if (answer === '') return false;
  const lower = answer.toLowerCase();
  if (['n', 'no', 'y', 'nope', 'cancel', 'stop'].includes(lower)) return false;
  // 强确认词的近似输入属于批准失败，不是新指令；不能让模型把 “Confirm!” 猜成纠正意图。
  if (strength === 'strong' && lower.startsWith(STRONG_CONFIRM_WORD)) return false;
  return true;
}

/**
 * 渲染终端确认卡。普通写入使用灰色边框，敏感写入使用黄色；旧值弱化、新值突出，
 * 语义目的置于字段表之前，使视线优先落在“为什么改”和“改成什么”。
 */
function renderCard(intent: WriteIntent, strength: ConfirmStrength): string {
  const sensitive = strength === 'strong';
  // 敏感操作使用醒目黄色，普通操作使用“常规但仍需注意”的灰色。
  const border = sensitive ? yellow : gray;

  const fields: [string, string][] = [['Action', intent.verb]];
  fields.push(['Target', intent.targetLabel ?? intent.args[1] ?? '(unspecified)']);

  const hasBefore = intent.before !== undefined && intent.before !== null;
  const hasAfter = intent.after !== undefined && intent.after !== null;

  if (hasBefore && hasAfter) {
    // 弱化当前值、突出新值，使视线落在变化本身。
    const changeRow = dim(display(intent.before)) + '  ' + glyph.arrow + '  ' + cyan(bold(display(intent.after)));
    fields.push(['Change', changeRow]);
  } else if (hasAfter) {
    fields.push(['Sets', cyan(bold(display(intent.after)))]);
  } else if (hasBefore) {
    fields.push(['Currently', dim(display(intent.before))]);
  }

  if (!hasAfter) {
    const extra = intent.args.slice(2).join(' ');
    if (extra) fields.push(['Args', extra]);
  }

  if (intent.sensitivity?.level === 'sensitive' && intent.sensitivity.reason) {
    fields.push([sensitive ? yellow('Why') : 'Why', describeSensitivity(intent.sensitivity.reason)]);
  }

  const labelWidth = Math.max(...fields.map(([l]) => visibleWidth(l)));
  // 标签统一弱化，各行值保留上方设置的语义颜色。
  const rows = fields.map(
    ([label, value]) =>
      dim(label + ' '.repeat(labelWidth - visibleWidth(label))) + '   ' + value,
  );

  const title = sensitive ? yellow('Strong confirmation required') : 'Confirmation required';
  const titlePlain = sensitive ? 'Strong confirmation required' : 'Confirmation required';

  return drawCard(title, titlePlain, intent.purpose, rows, border);
}

/**
 * 渲染批量确认卡。大量近似行会掩盖异常项，因此存在主导值时折叠为模式摘要，并把偏离项
 * 明确逐条列出；不存在主导值时才展示全部，任何分支都不能静默遗漏写入项。
 */
function renderBatchCard(
  intents: readonly WriteIntent[],
  purpose: string | undefined,
  strength: ConfirmStrength,
): string {
  const sensitive = strength === 'strong';
  const border = sensitive ? yellow : gray;

  const groups = new Map<string, WriteIntent[]>();
  for (const intent of intents) {
    const key = `${intent.groupLabel ?? ''}\u0000${display(intent.after)}`;
    const arr = groups.get(key);
    if (arr) arr.push(intent);
    else groups.set(key, [intent]);
  }
  const [dominantKey, dominantItems] = [...groups.entries()].sort(
    (a, b) => b[1].length - a[1].length,
  )[0] ?? ['', []];
  const isDominant = intents.length >= 3 && dominantItems.length / intents.length >= 0.6;

  const rows: string[] = [];
  if (isDominant) {
    rows.push(`${dominantItems.length} of ${intents.length} writes → ${cyan(bold(display(dominantItems[0]?.after)))} (pattern)`);
    const exceptions = intents.filter((i) => `${i.groupLabel ?? ''}\u0000${display(i.after)}` !== dominantKey);
    if (exceptions.length > 0) {
      rows.push('');
      rows.push(yellow(`${glyph.warn} ${exceptions.length} deviate from the pattern:`));
      for (const ex of exceptions) {
        const target = ex.targetLabel ?? ex.args[1] ?? '?';
        rows.push(`  ${target} → ${cyan(bold(display(ex.after)))}`);
      }
    }
  } else {
    // Table plans often contain several equally-sized field patterns (for
    // example 30 prices, 30 stocks, and 90 dimensions). Showing all 210 rows
    // makes the confirmation less readable, not more. Collapse only groups the
    // caller explicitly named; ordinary batches retain their item-by-item card.
    const grouped = [...groups.values()].filter((items) => items[0]?.groupLabel && items.length >= 3);
    const groupedItems = new Set(grouped.flat());
    for (const items of grouped) {
      rows.push(`${items.length} × ${items[0]!.groupLabel} → ${cyan(bold(display(items[0]!.after)))} (pattern)`);
    }
    for (const intent of intents) {
      if (groupedItems.has(intent)) continue;
      const target = intent.targetLabel ?? intent.args[1] ?? '?';
      const hasBefore = intent.before !== undefined && intent.before !== null;
      const change = hasBefore
        ? `${dim(display(intent.before))}  ${glyph.arrow}  ${cyan(bold(display(intent.after)))}`
        : cyan(bold(display(intent.after)));
      rows.push(`${target}   ${change}`);
    }
  }

  const sensitiveReasons = new Set(
    intents
      .filter((i): i is WriteIntent & { sensitivity: SensitivityVerdict } =>
        i.sensitivity?.level === 'sensitive' && i.sensitivity.reason !== undefined,
      )
      .map((i) => describeSensitivity(i.sensitivity.reason!)),
  );
  if (sensitiveReasons.size > 0) {
    rows.push('', yellow(`Why: ${[...sensitiveReasons].join('; ')}`));
  }

  const title = sensitive
    ? yellow(`Strong confirmation required (${intents.length} writes)`)
    : `Confirmation required (${intents.length} writes)`;
  const titlePlain = `${sensitive ? 'Strong confirmation required' : 'Confirmation required'} (${intents.length} writes)`;

  return drawCard(title, titlePlain, purpose, rows, border);
}

/**
 * Draw the card frame — border, title, wrapped purpose, body rows — shared by
 * the single-write and batch cards. Same box math either way; only the rows
 * (and whether they are field pairs or free text) differ between callers.
 */
function drawCard(
  title: string,
  titlePlain: string,
  purpose: string | undefined,
  rows: string[],
  border: (s: string) => string,
): string {
  // Purpose sentence: bold and above the rows so it reads first.
  const purposeLines = purpose?.trim() ? wrap(purpose.trim(), 64).map((l) => bold(l)) : [];

  const contentWidth = Math.max(
    ...rows.map(visibleWidth),
    ...purposeLines.map(visibleWidth),
    visibleWidth(titlePlain) + 2,
  );

  const hRule = '─';
  const headerPlain =
    '┌─ ' + titlePlain + ' ' + hRule.repeat(Math.max(1, contentWidth - visibleWidth(titlePlain))) + '┐';
  const top =
    border('┌─ ') +
    title +
    border(' ' + hRule.repeat(Math.max(1, contentWidth - visibleWidth(titlePlain))) + '┐');
  const bodyWidth = visibleWidth(headerPlain) - 4;
  const bot = border('└' + hRule.repeat(visibleWidth(headerPlain) - 2) + '┘');

  const lines: string[] = [];
  for (const line of purposeLines) lines.push(padBorder(line, bodyWidth, border));
  if (purposeLines.length > 0) lines.push(padBorder('', bodyWidth, border));
  for (const row of rows) lines.push(padBorder(row, bodyWidth, border));

  return [top, ...lines, bot].join('\n');
}

function padBorder(cell: string, bodyWidth: number, border: (s: string) => string): string {
  return border('│') + '  ' + cell + ' '.repeat(Math.max(0, bodyWidth - visibleWidth(cell))) + border('│');
}

/** A blank value is a fact about the field, not a missing row. */
function display(value: unknown): string {
  const text = String(value);
  return text.trim() === '' ? '(empty)' : text;
}

/**
 * Wrap on word boundaries; the purpose is a sentence, not a column.
 *
 * `width` is in terminal columns. Chinese has no spaces, so a long Chinese
 * sentence arrives as one "word" — it is broken by column instead, which is the
 * right break for a script that has no word boundaries to respect.
 */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';

  const flush = (): void => {
    if (line) lines.push(line);
    line = '';
  };

  for (const word of text.split(/\s+/).filter(Boolean)) {
    const sep = line === '' ? '' : ' ';
    if (visibleWidth(line) + visibleWidth(sep) + visibleWidth(word) <= width) {
      line += sep + word;
      continue;
    }
    flush();
    // A single word wider than the box: break it by column.
    if (visibleWidth(word) <= width) {
      line = word;
      continue;
    }
    for (const ch of word) {
      if (visibleWidth(line) + visibleWidth(ch) > width) flush();
      line += ch;
    }
  }
  flush();
  return lines;
}
