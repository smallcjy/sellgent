import { isSea } from 'node:sea';
import { dirname } from 'node:path';

/**
 * 返回默认资源路径的运行时基准：SEA 使用可执行文件目录，开发态沿用 cwd。显式环境变量
 * 路径不经过这里改写，以保持既有相对路径语义。
 */
export function getBaseDir(): string {
  return isSea() ? dirname(process.execPath) : process.cwd();
}
