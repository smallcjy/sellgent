import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 按“显式优先”解析浏览器 CLI：BROWSER_CLI_PATH、npm 全局包内的平台二进制、PATH。
 * Windows 的全局入口是 .cmd shim，而 Channel 刻意禁用 shell，因此必须直接定位 .exe。
 */

export interface BrowserBinary {
  path: string;
  /** 解析来源；启动时展示，便于识别误用的构建。 */
  source: 'env' | 'npm-global' | 'path';
}

const COMMAND_NAME = 'agent-browser';

export function resolveBrowserBinary(): BrowserBinary {
  const pinned = process.env.BROWSER_CLI_PATH?.trim();
  if (pinned) {
    if (!existsSync(pinned)) {
      throw new Error(
        `BROWSER_CLI_PATH points at ${pinned}, which does not exist.`,
      );
    }
    return { path: pinned, source: 'env' };
  }

  const bundled = findNpmGlobalBinary();
  if (bundled) return { path: bundled, source: 'npm-global' };

  return { path: COMMAND_NAME, source: 'path' };
}

/**
 * 在全局 npm 包的 bin 目录内定位 platform-arch 对应的真实可执行文件，绕过 shell shim。
 */
function findNpmGlobalBinary(): string | null {
  const prefix = npmGlobalPrefix();
  if (!prefix) return null;

  const binDir = join(prefix, 'node_modules', COMMAND_NAME, 'bin');
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const candidate = join(
    binDir,
    `${COMMAND_NAME}-${process.platform}-${process.arch}${suffix}`,
  );
  return existsSync(candidate) ? candidate : null;
}

function npmGlobalPrefix(): string | null {
  // 通过 npm 查询 prefix 可兼容 nvm、Volta 和自定义 prefix，且只在启动时执行一次。
  // Windows 上 npm 本身是 .cmd，必须经 shell 启动；命令是无插值的固定字面量，
  // 不引入用户输入形成的注入面。使用 execSync 也可避免 execFileSync 的 DEP0190 警告。
  try {
    const prefix = execSync('npm prefix --global', {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return prefix || null;
  } catch {
    return null;
  }
}
