import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getBaseDir } from './baseDir.js';

export async function setEnv(key: string, value: string) {
  // .env 始终以运行时基准目录为准（SEA 打包后为 exe 所在目录，开发态为 cwd），
  // 与 config.ts 加载 .env 用的路径保持一致（打包构建，实现计划 §资源路径）。
  const path = join(getBaseDir(), '.env');
  let text = '';
  try {
    text = await readFile(path, 'utf8');
  } catch {
    text = '';
  }

  const lines = text.split(/\r?\n/).filter(Boolean);
  const next = [];
  let found = false;

  for (const line of lines) {
    if (line.startsWith(`${key}=`)) {
      next.push(`${key}=${value}`);
      found = true;
    } else {
      next.push(line);
    }
  }

  if (!found) next.push(`${key}=${value}`);

  await writeFile(path, next.join('\n') + '\n', 'utf8');
}