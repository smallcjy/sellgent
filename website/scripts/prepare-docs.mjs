import {readFile, writeFile, readdir, mkdir, stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import matter from 'gray-matter';

const website = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(website, '..');
const docsDir = path.join(website, 'docs');
const staticDir = path.join(website, 'static');
const origin = new URL(process.env.DOCS_URL ?? 'https://smallcjy.github.io');
const base = process.env.DOCS_BASE_URL ?? '/sellgent/';
if (!base.startsWith('/') || !base.endsWith('/')) throw new Error('DOCS_BASE_URL must start and end with /.');
if (!['https:', 'http:'].includes(origin.protocol)) throw new Error('DOCS_URL must be an HTTP(S) origin.');
const siteUrl = new URL(base, origin).href;
const revision = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();
const sourceUrl = (source) => 'https://github.com/smallcjy/sellgent/blob/' + revision + '/' + source;
const envSource = await readFile(path.join(root, '.env.example'), 'utf8');
const variables = [...envSource.matchAll(/^(?:#\s*)?([A-Z][A-Z0-9_]*)=(.*)$/gm)];
const escapeCell = (value) => value.replaceAll('|', '&#124;').replaceAll('`', '&#96;');
const envDoc = [
  '---',
  'title: 环境变量',
  'sidebar_position: 2',
  'custom_edit_url: https://github.com/smallcjy/sellgent/edit/main/.env.example',
  'sources:',
  '  - .env.example',
  '  - src/runtime/config/config.ts',
  '---',
  '',
  '# 环境变量',
  '',
  '此页在构建时从仓库的 `.env.example` 生成，不读取真实 `.env`。',
  '',
  '下表是**配置示例，不是默认值表**。只有 `LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL` 为基础启动必填项；开启 Embedding、Rerank 或费用预算后，还有对应的条件必填配置。默认值、校验与变量之间的约束以配置加载器为准。',
  '',
  '修改配置后重新启动 CLI。模型请求、Embedding 与 Rerank 可以向对应服务发送任务或检索文本；开启前确认数据范围。不要把真实密钥放进文档、Issue 或截图。',
  '',
  '| 变量 | 示例值 |',
  '| --- | --- |',
  ...variables.map(([, key, value]) => '| `' + key + '` | `' + escapeCell(value) + '` |'),
  '',
  '## 源码入口',
  '',
  '- [配置示例](' + sourceUrl('.env.example') + ')',
  '- [配置加载与校验](' + sourceUrl('src/runtime/config/config.ts') + ')',
  '',
].join('\n');
await mkdir(path.join(docsDir, 'reference'), {recursive: true});
await mkdir(staticDir, {recursive: true});
await writeFile(path.join(docsDir, 'reference/environment.mdx'), envDoc);

async function walk(dir) {
  const entries = await readdir(dir, {withFileTypes: true});
  const nested = await Promise.all(entries.sort((a, b) => a.name.localeCompare(b.name)).map(async (entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.isFile() && /\.mdx?$/.test(entry.name) ? [full] : [];
  }));
  return nested.flat();
}

const pages = [];
const usedIds = new Set();
for (const file of await walk(docsDir)) {
  const raw = await readFile(file, 'utf8');
  const {data, content} = matter(raw);
  const relative = path.relative(docsDir, file).split(path.sep).join('/');
  const id = relative.replace(/\.mdx?$/, '');
  if (!data.title || !Array.isArray(data.sources) || data.sources.length === 0) {
    throw new Error(relative + ': title and non-empty sources are required.');
  }
  if (data.slug || data.id) throw new Error(relative + ': use file paths as stable document IDs.');
  if (usedIds.has(id)) throw new Error('Duplicate document ID: ' + id);
  usedIds.add(id);
  for (const source of data.sources) {
    const allowed = typeof source === 'string'
      && !source.split('/').some((part) => part === '..' || part === '.')
      && !source.startsWith('/')
      && !source.startsWith('doc/archive/')
      && !source.startsWith('legacy/')
      && (/^(src|samples|fixtures|website)\//.test(source)
        || ['PRODUCT.md', 'AGENTS.md', 'README.md', '.env.example', 'package.json'].includes(source)
        || source.startsWith('doc/decisions/'));
    if (!allowed) throw new Error(relative + ': disallowed source: ' + source);
    if (!(await stat(path.join(root, source))).isFile()) throw new Error(relative + ': source is not a file: ' + source);
  }
  pages.push({title: data.title, id, url: new URL('docs/' + id + '/', siteUrl).href, sources: data.sources, content});
}
await writeFile(path.join(staticDir, 'source-map.json'), JSON.stringify({
  buildRevision: revision,
  note: 'Source existence is checked at build time; this is not a content-correctness or review attestation.',
  pages: pages.map(({content, ...page}) => ({...page, sources: page.sources.map((source) => ({path: source, url: sourceUrl(source)}))})),
}, null, 2) + '\n');
await writeFile(path.join(staticDir, 'llms.txt'), [
  '# Sellgent',
  '',
  '> 浏览器 Agent 的使用、组件架构与 Harness 工程文档。当前实现、设计目标与学习结论分开标注。',
  '',
  'Build revision: ' + revision,
  '',
  '## Documentation',
  '',
  ...pages.map((page) => '- [' + page.title + '](' + page.url + ')'),
  '',
].join('\n'));
await writeFile(path.join(staticDir, 'llms-full.txt'), [
  '# Sellgent documentation',
  '',
  'Build revision: ' + revision,
  'This export contains public documentation only, never runtime sessions, profiles, memory or .env.',
  '',
  ...pages.map((page) => '---\n\nSource: ' + page.url + '\n\n' + page.content),
].join('\n'));
console.log('Prepared ' + pages.length + ' documents; validated source paths; generated environment reference and LLM exports.');
