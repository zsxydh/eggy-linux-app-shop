#!/usr/bin/env node
/**
 * 造「本地翻译」可选组件的压缩包：eggy-translate-v1.zip
 *
 * 里面两样东西：
 *   node_modules/  @huggingface/transformers + onnxruntime + sharp 及其依赖
 *   models/        Xenova/opus-mt-en-zh 量化模型（离线用，不再联网下）
 *
 * 主包不再带这些，用户在家目录 ~/.eggy/components/translate 里有一份才开翻译。
 * 只在 Linux 上跑（CI 里），生成后上传到 translate-v1 这个固定 tag 的 Release。
 *
 *   node tools/make-translate-payload.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'build', 'translate-payload');
const ZIP = path.join(ROOT, 'build', 'eggy-translate-v1.zip');

const VERSION = '1';
const TF_VERSION = '4.3.2';
const MODEL_ID = 'Xenova/opus-mt-en-zh';
const MIRROR = process.env.HF_HOST || 'https://hf-mirror.com';

function step(msg) {
  console.log('\n== ' + msg);
}

function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
}

step('清理 ' + OUT);
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.rmSync(ZIP, { force: true });

step('装运行时依赖');
fs.writeFileSync(
  path.join(OUT, 'package.json'),
  JSON.stringify(
    {
      name: 'eggy-translate-payload',
      version: VERSION,
      private: true,
      type: 'module',
      dependencies: { '@huggingface/transformers': TF_VERSION }
    },
    null,
    2
  ) + '\n',
  'utf8'
);
run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], OUT);

step('拉模型（量化版，约 100MB）');
const fetcher = path.join(OUT, 'fetch-model.mjs');
fs.writeFileSync(
  fetcher,
  `import { pipeline, env } from '@huggingface/transformers';
import path from 'node:path';

env.cacheDir = path.join(process.cwd(), 'models');
env.allowLocalModels = false;
env.allowRemoteModels = true;
env.remoteHost = ${JSON.stringify(MIRROR)};

await pipeline('translation', ${JSON.stringify(MODEL_ID)}, { dtype: 'q8' });
console.log('模型就位：' + env.cacheDir);
`,
  'utf8'
);
run(process.execPath, [fetcher], OUT);
fs.rmSync(fetcher, { force: true });

step('裁掉非 Linux 的原生库');
for (const plat of ['win32', 'darwin']) {
  const p = path.join(OUT, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6', plat);
  fs.rmSync(p, { recursive: true, force: true });
  console.log('· 删 ' + p);
}

// Electron 主进程走的是 onnxruntime-node，web 那套（138MB wasm）从来不加载。
// 删掉之后跑一遍冒烟，真能用才打包，不靠猜。
step('删掉用不上的 web 运行时');
const webPkg = path.join(OUT, 'node_modules', 'onnxruntime-web');
fs.rmSync(webPkg, { recursive: true, force: true });
console.log('· 删 ' + webPkg);

step('冒烟：离线翻一句');
const smoke = path.join(OUT, 'smoke.mjs');
fs.writeFileSync(
  smoke,
  `import path from 'node:path';
import { pathToFileURL } from 'node:url';

const tf = await import(pathToFileURL(path.join(process.cwd(), 'node_modules/@huggingface/transformers/dist/transformers.node.mjs')).href);
tf.env.cacheDir = path.join(process.cwd(), 'models');
tf.env.localModelPath = path.join(process.cwd(), 'models');
tf.env.allowRemoteModels = false;
tf.env.allowLocalModels = true;

const pipe = await tf.pipeline('translation', 'Xenova/opus-mt-en-zh', { dtype: 'q8' });
const out = await pipe('A simple text editor for Linux.', { max_new_tokens: 64 });
const zh = (Array.isArray(out) ? out[0] : out)?.translation_text || '';
console.log('译出：' + zh);
if (!zh || !/[\\u4e00-\\u9fff]/.test(zh)) throw new Error('冒烟失败，没译出中文');
`,
  'utf8'
);
run(process.execPath, [smoke], OUT);
fs.rmSync(smoke, { force: true });

step('写版本戳');
fs.writeFileSync(path.join(OUT, '.version'), VERSION, 'utf8');

const modelDir = path.join(OUT, 'models', 'Xenova', 'opus-mt-en-zh');
if (!fs.existsSync(path.join(modelDir, 'config.json'))) {
  throw new Error('模型目录不对，预期 models/Xenova/opus-mt-en-zh/config.json');
}

for (const part of ['node_modules', 'models']) {
  const p = path.join(OUT, part);
  const size = dirSize(p) / 1048576;
  console.log('· ' + part + '  ' + size.toFixed(1) + ' MB');
}

step('打包 zip');
run('zip', ['-r', '-q', '-6', ZIP, '.', '-x', 'package.json', '-x', 'package-lock.json'], OUT);

const mb = (fs.statSync(ZIP).size / 1048576).toFixed(1);
console.log('\n完成：' + ZIP + '  ' + mb + ' MB');

function dirSize(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSize(p);
    else if (e.isFile()) total += fs.statSync(p).size;
  }
  return total;
}

