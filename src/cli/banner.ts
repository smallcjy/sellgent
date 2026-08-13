/**
 * 生成 CLI 品牌区与操作提示。窄终端退化为单字形布局，避免横向换行破坏输入区域。
 */

import { stdout } from 'node:process';
import { bold, cyan, dim, gray, glyph, visibleWidth } from './style.js';
import pkg from '../../package.json' assert { type: 'json' };

const VERSION = `v${pkg.version}`;

/** 浏览器拟人图标；颜色是否生效由样式层统一决定。 */
const MASCOT = [
  '╭─────────╮',
  '│ ○ ○ ○   │',
  '├─────────┤',
  '│ ◉  ‿  ◉ │',
  '╰─────────╯',
].map(cyan);

/** 图标占用的终端列数，用于对齐右侧文案。 */
const MASCOT_WIDTH = visibleWidth(MASCOT[0]);

/**
 * 渲染启动横幅。权限文案由 CLI 预先生成，本层只负责布局，不解释或改变权限语义。
 */
export function renderBanner(permissionLines: string[]): string {
  const cols = stdout.columns ?? 80;

  // 窄终端使用单行品牌区，避免提示文本挤压图标。
  if (cols < 50) {
    return [
      '',
      `  ${cyan('◉')} ${bold(cyan('sellgent'))}  ${gray(VERSION)}`,
      ...permissionLines,
      '',
      dim(`  ${glyph.prompt} Ctrl+C interrupts; /permission to change confirm level; exit / quit to leave.`),
      '',
    ].join('\n');
  }

  // 常规终端将品牌文案垂直对齐到图标中部。
  const lines: string[] = [''];

  for (let r = 0; r < MASCOT.length; r++) {
    const mascotRow = MASCOT[r] + ' '.repeat(MASCOT_WIDTH - visibleWidth(MASCOT[r]));
    let textRow = '';

    if (r === 2) {
      textRow = `   ${bold(cyan('sellgent'))}  ${gray(VERSION)}`;
    } else if (r === 3) {
      textRow = `   ${dim('Say it. It clicks.')}`;
    }

    lines.push('  ' + mascotRow + textRow);
  }

  lines.push('');
  lines.push(...permissionLines);
  lines.push('');
  lines.push(dim(`  ${glyph.prompt} Ctrl+C interrupts a running task; press again while idle to exit.`));
  lines.push(dim(`  ${glyph.prompt} /permission to change what gets confirmed.`));
  lines.push(dim(`  ${glyph.prompt} Type exit / quit to leave.`));
  lines.push('');

  return lines.join('\n');
}
