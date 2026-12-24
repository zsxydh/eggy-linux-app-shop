'use strict';

/**
 * 可选组件：不随主包分发，用户点了才下载。
 *
 * 现在只有「本地翻译」一个：@huggingface/transformers + onnxruntime + 英文→中文模型，
 * 加起来三百多 MB，留在主包里让每次安装都多背三百多兆，而这些内容基本不会变。
 *
 * 安装位置固定在家目录的隐藏文件夹：~/.eggy/components/<id>
 * 绝对不能放 /tmp —— 那玩意儿重启就被系统清掉，模型得重新下三百兆。
 * 下载中的 zip 也放 ~/.eggy/tmp，别的地方一样不安全。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const downloader = require('./downloader');

// 固定 tag：组件内容不变，换版本只改这里
const TRANSLATE_URL =
  'https://github.com/zsxydh/eggy-linux-app-shop/releases/download/translate-v1/eggy-translate-v1.zip';
const TRANSLATE_VERSION = '1';

const COMPONENTS = {
  translate: {
    id: 'translate',
    label: '本地翻译',
    note: '英文描述译成中文，离线跑，不联网',
    url: TRANSLATE_URL,
    version: TRANSLATE_VERSION,
    sizeMb: 333
  }
};

function homeDir() {
  return os.homedir() || process.env.HOME || '/tmp';
}

function baseDir() {
  return path.join(homeDir(), '.eggy', 'components');
}

function tempDir() {
  const d = path.join(homeDir(), '.eggy', 'tmp');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function dirOf(id) {
  return path.join(baseDir(), id);
}

function stampOf(id) {
  return path.join(dirOf(id), '.version');
}

function readStamp(id) {
  try {
    return fs.readFileSync(stampOf(id), 'utf8').trim();
  } catch (_) {
    return '';
  }
}

function spec(id) {
  const s = COMPONENTS[id];
  if (!s) throw new Error('未知组件：' + id);
  return s;
}

/** 组件是否可用：目录里的版本戳要对得上，模型和库文件也得在 */
function status(id) {
  const s = spec(id);
  const dir = dirOf(id);
  const installed = readStamp(id) === s.version;
  let ready = false;
  if (installed) {
    const entry = path.join(dir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs');
    const model = path.join(dir, 'models', 'Xenova', 'opus-mt-en-zh', 'config.json');
    ready = fs.existsSync(entry) && fs.existsSync(model);
  }
  let sizeOnDisk = 0;
  if (installed) {
    try {
      sizeOnDisk = dirSize(dir);
    } catch (_) {}
  }
  return {
    id: s.id,
    label: s.label,
    note: s.note,
    version: s.version,
    downloadMb: s.sizeMb,
    dir,
    installed,
    ready,
    sizeMb: Math.round(sizeOnDisk / 1048576)
  };
}

function statusAll() {
  return Object.keys(COMPONENTS).map((id) => status(id));
}

function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(cur, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const e of ents) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(p);
      else {
        try {
          total += fs.statSync(p).size;
        } catch (_) {}
      }
    }
  }
  return total;
}

/** 解压 zip：优先用系统 unzip，没有就退 python3 zipfile，都不在才报错 */
function unzipTo(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  return new Promise((resolve, reject) => {
    execFile('unzip', ['-q', '-o', zipPath, '-d', destDir], { timeout: 600000 }, (err) => {
      if (!err) return resolve('unzip');
      execFile('python3', ['-m', 'zipfile', '-e', zipPath, destDir], { timeout: 600000 }, (err2) => {
        if (!err2) return resolve('python3');
        reject(new Error('解压失败：' + String((err2 && err2.message) || err2)));
      });
    });
  });
}

/**
 * 装组件：多线程下载 zip 到家目录，解压，写版本戳。
 * 走的是 Ghost 引擎，跟装应用同一条通道。
 */
async function install(id, opts = {}) {
  const s = spec(id);
  const log = opts.onLog || (() => {});
  const dir = dirOf(id);
  const tmpZip = path.join(tempDir(), `${id}-${Date.now()}.zip`);

  if (status(id).ready) {
    log('✓ ' + s.label + '已就绪，无需下载\n');
    return status(id);
  }

  log(`› 下载${s.label}组件（约 ${s.sizeMb} MB）…\n`);
  await downloader.download(s.url, tmpZip, {
    connections: opts.connections,
    splitKb: opts.splitKb,
    onProgress: opts.onProgress,
    signal: opts.signal,
    onLog: log
  });

  // 先解到旁边再改名，解一半断掉不会留下半个可用目录
  const staging = dir + '.new';
  fs.rmSync(staging, { recursive: true, force: true });
  log('› 解压到 ' + dir + ' …\n');
  const tool = await unzipTo(tmpZip, staging);
  log('· 解压用 ' + tool + '\n');

  const inner = firstChildIfSingle(staging);
  const from = inner || staging;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(from, dir);
  if (inner) fs.rmSync(staging, { recursive: true, force: true });

  fs.writeFileSync(stampOf(id), s.version, 'utf8');
  fs.rmSync(tmpZip, { force: true });

  const st = status(id);
  if (!st.ready) throw new Error('组件解压后不完整，缺库或模型文件');
  log(`✓ ${s.label}就绪，占 ${st.sizeMb} MB\n`);
  return st;
}

/** zip 里如果只有一个顶层目录（很常见），进去一层 */
function firstChildIfSingle(dir) {
  try {
    const ents = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.'));
    if (ents.length === 1 && ents[0].isDirectory()) return path.join(dir, ents[0].name);
  } catch (_) {}
  return '';
}

function remove(id) {
  const s = spec(id);
  fs.rmSync(dirOf(id), { recursive: true, force: true });
  return status(s.id);
}

/** 组件里 transformers 的入口文件，worker 拿它做动态 import */
function entryOf(id) {
  const dir = dirOf(id);
  return path.join(dir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs');
}

function modelDirOf(id) {
  return path.join(dirOf(id), 'models');
}

module.exports = {
  COMPONENTS,
  status,
  statusAll,
  install,
  remove,
  entryOf,
  modelDirOf,
  baseDir
};
