import { readFile, writeFile } from 'node:fs/promises';

export async function setEnv(key: string, value: string) {
  const path = '.env';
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