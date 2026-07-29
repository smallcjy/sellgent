/**
 * CLI 呈现样式层（display-only）—— 零运行时依赖的 ANSI 着色 + 字形常量。
 *
 * 设计约束：
 * - 纯呈现：绝不参与控制流 / 不触 store / 不改确认强度。
 * - 色彩门控：仅当 stdout 是 TTY 且未设 NO_COLOR 时着色；否则所有着色函数原样返回入参。
 *   这保证 `node:test`（非 TTY）下产出纯文本 —— confirm 单测的子串断言不受影响。
 * - 凭证安全：本模块只做字符串包装，不读任何环境变量的凭证；调用方仍负责脱敏。
 */

import { stdout } from 'node:process';

/**
 * 是否启用 ANSI 着色。遵循社区约定：
 * - `NO_COLOR`（任意非空值）→ 关（https://no-color.org/）。
 * - `FORCE_COLOR`（任意非空值）→ 开（便于管道 / CI 里强制）。
 * - 否则以 `stdout.isTTY` 为准。
 * 运行时求值一次即可（进程内 TTY 状态不变）。
 */
export const colorEnabled: boolean = (() => {
  if (process.env.NO_COLOR != null && process.env.NO_COLOR !== '') return false;
  if (process.env.FORCE_COLOR != null && process.env.FORCE_COLOR !== '') return true;
  return Boolean(stdout.isTTY);
})();

/** 用给定 SGR 代码包裹文本；着色关闭时原样返回（保证非 TTY / 测试下为纯文本）。 */
function wrap(open: string, text: string): string {
  if (!colorEnabled) return text;
  return `\x1b[${open}m${text}\x1b[0m`;
}

export const bold = (t: string): string => wrap('1', t);
export const dim = (t: string): string => wrap('2', t);
export const italic = (t: string): string => wrap('3', t);
export const cyan = (t: string): string => wrap('36', t);
export const green = (t: string): string => wrap('32', t);
export const yellow = (t: string): string => wrap('33', t);
export const red = (t: string): string => wrap('31', t);
export const gray = (t: string): string => wrap('90', t);
export const magenta = (t: string): string => wrap('35', t);

/** 字形常量（对齐 Claude Code 风格）。非 TTY 下同样可用（纯 Unicode，不依赖着色）。 */
export const glyph = {
  toolCall: '⏺', // 工具调用行首标记
  resultBranch: '⎿', // 工具结果子行（树枝）
  prompt: '›', // 用户输入 / 确认提示的前导符
  warn: '⚠',
  bullet: '•',
  arrow: '→',
  more: '⋯', // 内容被截断（还有看不见的行）
} as const;

/** 一条水平分隔线（默认宽度贴合确认预览的既有 50 宽约定）。 */
export function rule(width = 50): string {
  return gray('─'.repeat(width));
}

/**
 * 结果树的缩进子行渲染：首行以 `⎿` 起，后续行对齐缩进。
 * 用于把多行工具结果排成 Claude Code 那种 branch 缩进块（display-only）。
 */
export function branch(lines: string[]): string {
  if (lines.length === 0) return '';
  const head = `  ${gray(glyph.resultBranch)} ${lines[0]}`;
  const rest = lines.slice(1).map((l) => `     ${l}`);
  return [head, ...rest].join('\n');
}

// ── 闭合输入框渲染（配合 lineEditor 的 raw-mode 自绘输入器）──────────────
// 全四边闭合、宽度自适应终端、随内容多行折行。由自绘输入器每次按键整块重绘（见 lineEditor.ts）。

/** ANSI SGR 转义序列匹配（用于按「可见宽度」而非字节长度对齐边框）。 */
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;

/** 去除 ANSI 着色，得到用于宽度计算的纯文本。 */
export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

/**
 * 字符串的终端可见宽度（display-only 近似）：去 ANSI 后，CJK / 全角字符计 2 列，其余计 1 列。
 * 覆盖本产品可能出现的中文商品标题 / 全角标点；不处理组合字符 / emoji 变体（超出所需精度）。
 */
export function visibleWidth(s: string): number {
  const plain = stripAnsi(s);
  let w = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    w += isWide(cp) ? 2 : 1;
  }
  return w;
}

/**
 * 单个字符的终端列宽（1 或 2）。布局引擎按列折行时逐字符累加，需要这个粒度 ——
 * `visibleWidth` 只给整串的和，用它做折行会退化成「先切再量」的试错。
 */
export function charWidth(ch: string): number {
  return isWide(ch.codePointAt(0) ?? 0) ? 2 : 1;
}

/** 是否为占 2 列的宽字符（CJK 统一表意 / 全角 / 假名 / 韩文 / CJK 标点等常见区间）。 */
function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK 部首 / 康熙 / 标点
    (cp >= 0x3041 && cp <= 0x33ff) || // 假名 / 韩文兼容 / CJK 符号
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK 扩展 A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK 统一表意
    (cp >= 0xa000 && cp <= 0xa4cf) || // 彝文
    (cp >= 0xac00 && cp <= 0xd7a3) || // 韩文音节
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK 兼容表意
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK 兼容形式
    (cp >= 0xff00 && cp <= 0xff60) || // 全角 ASCII / 标点
    (cp >= 0xffe0 && cp <= 0xffe6) || // 全角符号
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK 扩展 B+
  );
}

/** 输入框内宽（不含左右边框与各 1 列内边距），自适应终端宽度，夹在 [20, 100]。 */
export function inputBoxInnerWidth(): number {
  const cols = stdout.columns ?? 80;
  // 结构：`│ ` + 内容(innerWidth) + ` │` = innerWidth + 4 列，故内宽 = cols - 4。
  return Math.max(20, Math.min(cols - 4, 100));
}

/** 一行装饰用的圆角闭合框（供确认预览等静态内容复用；宽度按内容自适应，多行居左）。 */
export interface BoxChars {
  tl: string;
  tr: string;
  bl: string;
  br: string;
  h: string;
  v: string;
}

/** 圆角框线字符（Claude Code 风格）。 */
export const ROUND_BOX: BoxChars = {
  tl: '╭',
  tr: '╮',
  bl: '╰',
  br: '╯',
  h: '─',
  v: '│',
};

/**
 * 把若干「视觉宽度已知」的内容行渲染成一个闭合框（display-only）。
 * @param lines 已着色的内容行（可含 ANSI；宽度按 visibleWidth 计）。
 * @param innerWidth 框内宽（不含边框与内边距）。过宽的行不截断，仅右侧不补空（保证不错位优先于填满）。
 * @param colorize 边框着色函数（默认 gray）。
 */
export function renderBox(
  lines: string[],
  innerWidth: number,
  colorize: (s: string) => string = gray,
  chars: BoxChars = ROUND_BOX,
): string {
  const top = colorize(`${chars.tl}${chars.h.repeat(innerWidth + 2)}${chars.tr}`);
  const bottom = colorize(`${chars.bl}${chars.h.repeat(innerWidth + 2)}${chars.br}`);
  const v = colorize(chars.v);
  const body = lines.map((ln) => {
    const pad = Math.max(0, innerWidth - visibleWidth(ln));
    return `${v} ${ln}${' '.repeat(pad)} ${v}`;
  });
  return [top, ...body, bottom].join('\n');
}
