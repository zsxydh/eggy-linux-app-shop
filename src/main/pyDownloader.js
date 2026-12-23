'use strict';

/**
 * 可选下载模块：Python 分片下载器（downloader/eggy_dl.py）。
 *
 * 模块独立成一个 zip 挂到每个 Release 上，仓库里也留了一份源文件。
 * 没装模块时整条链路只用单线程，装了才放开 1–256 连接，
 * 并额外拿到断点续传和失败区间重分配。
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, execFileSync } = require('node:child_process');

const MODULE_DIR_NAME = 'downloader';
const SCRIPT_NAME = 'eggy_dl.py';

// asar 内随包分发的那一份
function bundledScript() {
  return path.join(__dirname, '..', '..', 'downloader', SCRIPT_NAME);
}

function moduleDir(userDataDir) {
  return path.join(userDataDir, MODULE_DIR_NAME);
}

function installedScript(userDataDir) {
  return path.join(moduleDir(userDataDir), SCRIPT_NAME);
}

function findPython() {
  for (const bin of ['python3', 'python']) {
    try {
      const out = execFileSync(bin, ['-c', 'import sys;print(sys.version_info[0])'], {
        timeout: 5000,
        encoding: 'utf8'
      });
      if (String(out).trim() === '3') return bin;
    } catch (_) {}
  }
  return '';
}

let cached = null;

/**
 * @param {string} userDataDir
 * @returns {{available:boolean, python:string, script:string, cap:number, reason:string, installed:boolean}}
 */
function status(userDataDir) {
  if (cached && cached.dir === userDataDir) return cached.info;
  const python = process.platform === 'linux' ? findPython() : '';
  const script = userDataDir ? installedScript(userDataDir) : '';
  const installed = Boolean(script && fs.existsSync(script));
  const available = Boolean(python && installed);
  let reason = '';
  if (!python) reason = '缺少 python3';
  else if (!installed) reason = '模块未安装';

  const info = {
    available,
    installed,
    python,
    script,
    cap: available ? 256 : 1,
    reason
  };
  cached = { dir: userDataDir, info };
  return info;
}

function refresh(userDataDir) {
  cached = null;
  return status(userDataDir);
}

/**
 * 把随包分发的脚本铺到 userData/downloader 下，等于「安装模块」。
 * 目标目录可写就够了，不需要 root。
 */
function install(userDataDir) {
  const src = bundledScript();
  if (!fs.existsSync(src)) throw new Error('包里缺少 downloader/eggy_dl.py');
  const dir = moduleDir(userDataDir);
  fs.mkdirSync(dir, { recursive: true });
  const dest = installedScript(userDataDir);
  fs.copyFileSync(src, dest);
  fs.chmodSync(dest, 0o755);
  return refresh(userDataDir);
}

/** 从用户选的 zip 里解出脚本，同名覆盖 */
function installFromZip(userDataDir, zipPath) {
  const buf = fs.readFileSync(zipPath);
  const target = extractFile(buf, SCRIPT_NAME);
  if (!target) throw new Error('zip 里没找到 ' + SCRIPT_NAME);
  const dir = moduleDir(userDataDir);
  fs.mkdirSync(dir, { recursive: true });
  const dest = installedScript(userDataDir);
  fs.writeFileSync(dest, target);
  fs.chmodSync(dest, 0o755);
  return refresh(userDataDir);
}

/** 极简 zip 解压：只取单文件，够用就行，不引第三方库 */
function extractFile(buf, name) {
  let off = 0;
  while (off + 30 <= buf.length) {
    if (buf.readUInt32LE(off) !== 0x04034b50) break;
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const fname = buf.slice(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    const data = buf.slice(dataStart, dataStart + compSize);
    if (path.basename(fname) === name) {
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data);
      throw new Error('不支持的压缩方式 ' + method);
    }
    off = dataStart + compSize;
    if (!compSize) break;
  }
  return null;
}

function uninstall(userDataDir) {
  const dir = moduleDir(userDataDir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
  return refresh(userDataDir);
}

/**
 * 用 Python 模块下载，onProgress 回调格式与内置引擎一致。
 */
function download(url, dest, opts = {}) {
  const { threads = 8, onProgress, signal, userDataDir } = opts;
  const info = status(userDataDir);
  if (!info.available) {
    return Promise.reject(new Error('下载模块未就绪：' + (info.reason || '未知')));
  }

  return new Promise((resolve, reject) => {
    const args = [info.script, '--url', url, '--out', dest, '--threads', String(threads)];
    let child;
    try {
      child = spawn(info.python, args, {
        env: { ...process.env, PYTHONUNBUFFERED: '1', LC_ALL: 'C.UTF-8' }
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
        if (onProgress) onProgress({ got, total: total || got, speed: 0, parts, done: true });
        resolve({ bytes: got || total, parts, engine: 'python', splits: splitCount });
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
  uninstall,
  download,
  moduleDir,
  installedScript
};
