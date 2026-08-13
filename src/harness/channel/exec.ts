import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

/**
 * 只执行浏览器命令的进程边界。
 *
 * 模型只能提供 argv 数组，永不形成 shell 字符串；全局参数完全由运行时组装，模型不能
 * 改写 session 或其他边界配置。浏览器输出原样返回，使上层依据真实页面事实而非猜测。
 */

export type SpawnFunction = (
  command: string,
  args: string[],
  options?: SpawnOptions,
) => ChildProcess;

export interface ChannelExecOptions {
  /** 会话名；禁止为空，避免不同运行共享匿名状态。 */
  sessionName: string;
  /** 浏览器 CLI 二进制路径。 */
  binaryPath: string;
  /** 单条命令超时，单位毫秒。 */
  timeoutMs: number;
  /** 取消执行中的命令，用于回合中的 Ctrl+C。 */
  signal?: AbortSignal;
  /** 请求 JSON envelope 而非文本，供内部 probe 使用。 */
  json?: boolean;
  /** 将页面来源的输出限制在 N 个字符内。 */
  maxOutput?: number;
  /** 为页面来源的输出添加边界标记。 */
  contentBoundaries?: boolean;
  /** 复用 Chrome profile 以保留用户登录态。 */
  profile?: string;
  /** 从 JSON 文件加载 cookies 与 localStorage。 */
  state?: string;
  /** 显示浏览器窗口；缺省为无头模式。 */
  headed?: boolean;
  /**
   * 传给 Chrome 而非 CLI 的启动参数；按上游协议合并为一个逗号分隔的 --args 值。
   */
  chromeArgs?: readonly string[];
  /** 测试时注入，生产环境使用 node:child_process.spawn。 */
  spawnFn?: SpawnFunction;
}

/** 浏览器原始输出，不解释其语义，也不映射成领域状态。 */
export interface ChannelResult {
  /** 进程退出码；被信号终止时为 null。 */
  exitCode: number | null;
  /** 原样 stdout。 */
  stdout: string;
  /** 原样 stderr。 */
  stderr: string;
}

export class ChannelAbortError extends Error {
  constructor() {
    super('The browser command was cancelled.');
    this.name = 'ChannelAbortError';
  }
}

/**
 * 执行一条浏览器子命令。argv 原样透传；分类必须在到达此函数前完成，避免进程层
 * 再形成一套可能漂移的准入规则。
 */
export function execChannel(
  argv: readonly string[],
  options: ChannelExecOptions,
): Promise<ChannelResult> {
  if (!options.sessionName.trim()) {
    throw new Error('A browser session name is required.');
  }
  if (argv.length === 0) {
    throw new Error('A browser command is required.');
  }
  if (options.signal?.aborted) throw new ChannelAbortError();

  const spawnFn = options.spawnFn ?? (spawn as SpawnFunction);
  const args = [...globalArgs(options), ...argv];

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawnFn(options.binaryPath, args, {
      shell: false, // 安全边界：浏览器 argv 永远不能进入 shell。
      timeout: options.timeoutMs,
    });

    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', onAbort);
      finish();
    };
    const onAbort = (): void => {
      child.kill();
      settle(() => reject(new ChannelAbortError()));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    // 非零退出码是浏览器事实，模型需要读取它后决定下一步；只有取消和进程启动失败 reject。
    child.on('exit', (code: number | null) =>
      settle(() => resolve({ exitCode: code, stdout, stderr })),
    );
    child.on('error', (error: Error) =>
      settle(() =>
        reject(new Error(`The browser command could not start: ${error.message}`)),
      ),
    );
  });
}

/** 由运行时组装的全局参数；模型不能参与。 */
function globalArgs(options: ChannelExecOptions): string[] {
  const args = ['--session', options.sessionName];
  if (options.json) args.push('--json');
  if (options.contentBoundaries) args.push('--content-boundaries');
  if (options.maxOutput != null) args.push('--max-output', String(options.maxOutput));
  if (options.profile) args.push('--profile', options.profile);
  if (options.state) args.push('--state', options.state);
  if (options.headed) args.push('--headed');
  if (options.chromeArgs?.length) args.push('--args', options.chromeArgs.join(','));
  return args;
}
