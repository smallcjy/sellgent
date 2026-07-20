import { isSea } from 'node:sea';
import { dirname } from 'node:path';

/**
 * 运行时基准目录（打包构建，实现计划 §资源路径）。
 *
 * SEA 打包后 `__dirname` / `import.meta.dirname` 均指向 exe 所在位置，且不可作为
 * 源码相对路径使用；`process.cwd()` 则取决于用户从哪个目录启动 exe，不稳定。
 * 本函数统一给出「应作为默认资源路径基准的目录」：
 * - SEA 环境（`node:sea` 的 `isSea()` 为真）→ exe 所在目录（`dirname(process.execPath)`）；
 * - 非 SEA（开发态 `tsx`/`node` 直跑）→ `process.cwd()`（沿用既有开发行为，通常即项目根）。
 *
 * 仅作默认值来源：显式环境变量（如 LOG_FILE / SESSION_FILE）配置的路径不经此函数改写，
 * 一律按用户给的路径原样使用（相对 cwd），保持向后兼容。
 */
export function getBaseDir(): string {
  return isSea() ? dirname(process.execPath) : process.cwd();
}
