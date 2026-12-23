'use strict';

/**
 * 可选下载模块：Python 引擎（downloader/ghost，取自 Ghost-Downloader-3 核心）。
 *
 * 模块独立成一个 zip 挂到每个 Release 上，仓库里也留了一份源码。
 * 没装模块时整条链路只用单线程，装了才放开多连接，
 * 并额外拿到断点续传、分片切分与失败区间重分配。
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, execFileSync } = require('node:child_process');

const MODULE_DIR_NAME = 'downloader';
const SCRIPT_REL = path.join('ghost', 'run.py');
const REQUIRED_PY = ['wreq', 'loguru', 'certifi'];

// asar 内随包分发的那一份；electron-builder 会把它解包到 app.asar.unpacked
function bundledDir() {
  const inner = path.join(__dirname, '..', '..', 'downloader');
  const unpacked = inner.split('app.asar').join('app.asar.unpacked');
  if (unpacked !== inner && fs.existsSync(path.join(unpacked, SCRIPT_REL))) return unpacked;
  return inner;
}

function moduleDir(userDataDir) {
  return path.join(userDataDir, MODULE_DIR_NAME);
}

function installedScript(userDataDir) {
  return path.join(moduleDir(userDataDir), SCRIPT_REL);
}

function findPython() {
  for (const bin of ['python3', 'python']) {
    try {
      const out = execFileSync(bin, ['-c', 'import sys;print(sys.version_info[0], sys.version_info[1])'], {
        timeout: 5000,
        encoding: 'utf8'
      });
      const [major, minor] = String(out).trim().split(' ').map(Number);
      if (major === 3 && minor >= 10) return bin;
    } catch (_) {}
  }
  return '';
}

/** 引擎依赖 wreq / loguru / certifi，缺了就等于模块不可用 */
function missingDeps(python) {
  if (!python) return REQUIRED_PY.slice();
  const probe =
    'import importlib.util as u;' +
    'mods=["wreq","loguru","certifi"];' +
    'print(",".join(m for m in mods if u.find_spec(m) is None))';
  try {
    const out = execFileSync(python, ['-c', probe], { timeout: 20000, encoding: 'utf8' });
    return String(out).trim().split(',').filter(Boolean);
  } catch (_) {
    return REQUIRED_PY.slice();
  }
}

let cached = null;

/**
 * @param {string} userDataDir
 * @returns {{available:boolean, python:string, script:string, cap:number, reason:string, installed:boolean, deps:string[]}}
 */
function status(userDataDir) {
  if (cached && cached.dir === userDataDir) return cached.info;
  const python = findPython();
  const script = userDataDir ? installedScript(userDataDir) : '';
  const installed = Boolean(script && fs.existsSync(script));
  const deps = python && installed ? missingDeps(python) : REQUIRED_PY.slice();
  const available = Boolean(python && installed && deps.length === 0);

  let reason = '';
  if (!python) reason = '缺少 python3';
  else if (!installed) reason = '模块未安装';
  else if (deps.length) reason = '缺少依赖 ' + deps.join(' ');

  const info = {
    available,
    installed,
    python,
    script,
    cap: available ? 256 : 1,
    reason,
    deps
  };
  cached = { dir: userDataDir, info };
  return info;
}

function refresh(userDataDir) {
  cached = null;
  return status(userDataDir);
}

/** 递归复制随包分发的整个 downloader 目录到 userData/downloader */
function install(userDataDir) {
  const src = bundledDir();
  if (!fs.existsSync(path.join(src, SCRIPT_REL))) {
    throw new Error('包里缺少 downloader/' + SCRIPT_REL);
  }
  const dir = moduleDir(userDataDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(src, dir, { recursive: true, force: true });
  return refresh(userDataDir);
}

/** 从用户选的 zip 里整包解压到 userData/downloader */
function installFromZip(userDataDir, zipPath) {
  const buf = fs.readFileSync(zipPath);
  const files = extractAll(buf);
  if (!files.some((f) => f.name.replace(/\\/g, '/').endsWith('ghost/run.py'))) {
    throw new Error('zip 里没找到 ghost/run.py');
  }
  const dir = moduleDir(userDataDir);
  fs.mkdirSync(dir, { recursive: true });
  for (const file of files) {
    const rel = file.name.replace(/\\/g, '/').replace(/^\.\//, '');
    if (rel.endsWith('/')) continue;
    const dest = path.join(dir, rel);
    if (!dest.startsWith(dir)) continue; // 防目录穿越
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.data);
  }
  return refresh(userDataDir);
}

/** 极简 zip 解压：只认 method 0 / 8，不引第三方库 */
function extractAll(buf) {
  const out = [];
  let off = 0;
  while (off + 30 <= buf.length) {
    if (buf.readUInt32LE(off) !== 0x04034b50) break;
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.slice(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    const raw = buf.slice(dataStart, dataStart + compSize);
    off = dataStart + compSize;
    if (name.endsWith('/') || compSize === 0 && name.endsWith('/')) continue;
    if (method === 0) out.push({ name, data: raw });
    else if (method === 8) out.push({ name, data: zlib.inflateRawSync(raw) });
  }
  return out;
}

/** 给引擎补齐 pip 依赖，PEP 668 环境自动加 --break-system-packages */
function installDeps(userDataDir) {
  const info = refresh(userDataDir);
  if (!info.python) throw new Error('缺少 python3');
  const base = ['-m', 'pip', 'install', '--user', '--disable-pip-version-check', ...REQUIRED_PY];
  const attempts = [base, [...base, '--break-system-packages']];
  let last = '';
  for (const args of attempts) {
    try {
      execFileSync(info.python, args, { timeout: 180000, encoding: 'utf8' });
      last = '';
      break;
    } catch (e) {
      last = String(e.stderr || e.message || '');
      if (!/externally-managed|break-system-packages/i.test(last)) break;
    }
  }
  if (last) throw new Error('依赖安装失败：' + last.split('\n').filter(Boolean).slice(-3).join(' '));
  return refresh(userDataDir);
}

function uninstall(userDataDir) {
  const dir = moduleDir(userDataDir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
  return refresh(userDataDir);
}

/**
 * 用 Python 引擎下载，onProgress 回调格式与内置引擎一致。
 * 默认 --split-mb 8：上游切分阈值太小会导致频繁重连，实测反而更慢。
 */
function download(url, dest, opts = {}) {
  const { threads = 8, onProgress, signal, userDataDir } = opts;
  const info = status(userDataDir);
  if (!info.available) {
    return Promise.reject(new Error('下载模块未就绪：' + (info.reason || '未知')));
  }

  return new Promise((resolve, reject) => {
    const args = [
      info.script,
      '--url', url,
      '--out', dest,
      '--threads', String(threads),
      '--split-mb', '8'
    ];
    let child;
    try {
      child = spawn(info.python, args, {
        env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', LC_ALL: 'C.UTF-8' }
      });
    } catch (e) {
      reject(e);
      return;
    }

    let buf = '';
    let parts = threads;
    let total = 0;
    let got = 0;
    let splitCount = 0;
    let failed = '';

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch (_) {}
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch (_) {
          continue;
        }
        if (evt.t === 'size') {
          total = evt.size || 0;
          if (evt.threads) parts = evt.threads;
          if (onProgress && evt.resume) onProgress({ got: 0, total, speed: 0, parts, resume: true });
        } else if (evt.t === 'prog') {
          got = evt.got || 0;
          total = evt.total || total;
          parts = evt.parts || parts;
          if (onProgress) {
            onProgress({ got, total, speed: Math.max(0, evt.speed || 0), parts });
          }
        } else if (evt.t === 'split') {
          splitCount += 1;
          if (onProgress) {
            onProgress({ got, total, speed: 0, parts, split: splitCount });
          }
        } else if (evt.t === 'err') {
          failed = evt.msg || '下载出错';
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      const s = chunk.toString().trim();
      if (s) failed = failed || s;
    });

    child.on('error', (e) => reject(e));
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (code === 0) {
        let size = 0;
        try {
          size = fs.statSync(dest).size;
        } catch (_) {}
        const bytes = size || got || total;
        if (onProgress) onProgress({ got: bytes, total: bytes, speed: 0, parts, done: true });
        resolve({ bytes, parts, engine: 'python', splits: splitCount });
      } else {
        reject(new Error(failed || '下载模块退出码 ' + code));
      }
    });
  });
}

module.exports = {
  status,
  refresh,
  install,
  installFromZip,
  installDeps,
  uninstall,
  download,
  moduleDir,
  installedScript
};
