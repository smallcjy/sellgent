import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

async function filesBelow(path: string): Promise<string[]> {
  const output: string[] = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'vendor', '.git'].includes(entry.name)) continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) output.push(...await filesBelow(child));
    else output.push(child);
  }
  return output;
}

test('release static invariants prohibit executable Skill artifacts and domain imports in governance core', async () => {
  const skillFiles = (await filesBelow(join(root, 'skills'))).filter(path => ['.yaml', '.yml', '.json'].includes(extname(path)));
  for (const path of skillFiles) {
    const text = await readFile(path, 'utf8');
    assert.doesNotMatch(text, /(?:^|\n)\s*(?:workflow|workflows|steps?|state[_-]?machine|scripts?|selectors?)\s*:/i, relative(root, path));
  }
  const coreRoots = ['governance', 'workspace', 'verification'].map(name => join(root, 'src', name));
  for (const base of coreRoots) for (const path of (await filesBelow(base)).filter(path => path.endsWith('.ts') && !path.endsWith('.test.ts'))) {
    const text = await readFile(path, 'utf8');
    assert.doesNotMatch(text, /from\s+['"]\.\.\/domain\//, relative(root, path));
  }
});

test('governance runtime-visible strings are English', async () => {
  const runtimeFiles = ['src/governance', 'src/workspace', 'src/verification'].flatMap(() => [] as string[]);
  for (const base of ['governance', 'workspace', 'verification']) runtimeFiles.push(...(await filesBelow(join(root, 'src', base))).filter(path => path.endsWith('.ts') && !path.endsWith('.test.ts')));
  for (const path of runtimeFiles) {
    const text = await readFile(path, 'utf8');
    const literals = [...text.matchAll(/(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g)].map(match => match[2]);
    assert.equal(literals.some(value => /\p{Script=Han}/u.test(value)), false, relative(root, path));
  }
});
