// 打包构建脚本（Windows x64 SEA，实现计划 §打包构建）。
//
// 步骤：esbuild 把 src/index.ts + 全部依赖（openai / dotenv / zod 等）打成单文件 CJS bundle
// （SEA 的 main 只能加载 Node 内置模块，第三方包必须先内联，见需求 §资源路径），
// 再用 `node --build-sea` 一步生成注入好的可执行文件（Node 22+ 单步流程，不再需要单独跑 postject）。
//
// 产物：dist/sellgent.exe（Windows x64，随运行机器的 node 版本；本项目当前锁定 Node 22+）。
// 运行期资源路径（.env / data / logs / sessions）由 src/runtime/env/baseDir.ts 统一解析为 exe 所在目录。
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const distDir = join(root, 'dist');
const bundlePath = join(distDir, 'bundle.cjs');
const exePath = join(distDir, 'sellgent.exe');
const seaConfigPath = join(root, 'sea-config.json');

if (process.platform !== 'win32') {
  console.error('build-exe: 本脚本只产出 Windows x64 可执行文件，请在 Windows 上运行。');
  process.exit(1);
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

console.log('[1/2] esbuild bundling src/index.ts -> dist/bundle.cjs ...');
await build({
  entryPoints: [join(root, 'src', 'index.ts')],
  outfile: bundlePath,
  bundle: true,
  platform: 'node',
  format: 'cjs', // SEA useCodeCache 要求 mainFormat=commonjs（默认值），故打成 CJS
  target: 'node22',
  external: [], // 全量内联，不依赖打包后机器上的 node_modules
  logLevel: 'info',
});

console.log('[2/2] node --build-sea (bundle blob + inject) -> dist/sellgent.exe ...');
if (existsSync(exePath)) rmSync(exePath);
execFileSync(process.execPath, ['--build-sea', seaConfigPath], { stdio: 'inherit' });

if (!existsSync(exePath)) {
  console.error(`build-exe: 未在预期路径生成可执行文件：${exePath}`);
  process.exit(1);
}

console.log(`\nDone: ${exePath}`);
console.log('运行前请把 .env（可从 .env.example 复制）、data/ 放到 exe 同目录；logs/ / sessions/ 会自动创建。');
