/**
 * 轻量等待指示器（display-only，NF-4.1）—— LLM 首个输出到达前的「思考中」动画。
 *
 * 约束：
 * - 纯呈现：不参与控制流，start/stop 是幂等的副作用；被 abort / 首个 delta / 工具调用清除。
 * - 仅在 TTY 下动画；非 TTY（管道 / 测试）下 start/stop 均为 no-op，不产出任何字符，
 *   避免污染重定向输出与单测断言。
 * - 单行原地刷新：用 `\r` 回车覆写；stop 时用清行序列擦净，不留残影。
 */

import { stdout } from 'node:process';
import { colorEnabled, dim } from './style.js';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const INTERVAL_MS = 80;

export class Spinner {
  private timer: NodeJS.Timeout | null = null;
  private frame = 0;
  private readonly active: boolean = Boolean(stdout.isTTY);

  /** 启动动画（幂等）。非 TTY 下 no-op。 */
  start(label = 'Thinking'): void {
    if (!this.active || this.timer) return;
    this.frame = 0;
    const render = (): void => {
      const spin = FRAMES[this.frame % FRAMES.length];
      const text = ` ${spin} ${label}…`;
      stdout.write(`\r${colorEnabled ? dim(text) : text}`);
      this.frame++;
    };
    render();
    this.timer = setInterval(render, INTERVAL_MS);
    // 不阻止进程退出（这是纯装饰计时器）。
    this.timer.unref?.();
  }

  /** 停止动画并擦净当前行（幂等）。非 TTY 下 no-op。 */
  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    // 清整行 + 回到行首，使后续输出从干净行开始。
    stdout.write('\r\x1b[2K');
  }
}
