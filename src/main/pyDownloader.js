'use strict';

/**
 * 可选下载模块：Python 引擎（downloader/ghost，取自 Ghost-Downloader-3 核心）。
 *
 * 模块独立成一个 zip 挂到每个 Release 上，仓库里也留了一份源码。
 * 没装模块时整条链路只用单线程，装了才放开多连接，
 * 并额外拿到断点续传、分片切分与失败区间重分配。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, execFileSync } = require('node:child_process');
const logger = require('./logger');

const MODULE_DIR_NAME = 'downloader';
const BIN_NAME = 'eggy-dl';
const SCRIPT_REL = path.join('ghost', 'run.py');
const REQUIRED_PY = ['wreq', 'loguru', 'certifi'];
const RELEASE_API = 'https://api.github.com/repos/zsxydh/eggy-linux-app-shop/releases/latest';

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

/** Nuitka 编出来的单文件可执行程序，有它就不用 python 和 pip */
function installedBinary(userDataDir) {
  return userDataDir ? path.join(moduleDir(userDataDir), BIN_NAME) : '';
}

/** 引擎版本戳：run.py 的命令行协议一变就要往上加，老目录会被判成需要重装 */
const ENGINE_VERSION = '8';
const STAMP_NAME = '.engine-version';

function readStamp(userDataDir) {
  try {
    return fs.readFileSync(path.join(moduleDir(userDataDir), STAMP_NAME), 'utf8').trim();
  } catch (_) {
    return '';
  }
}

function writeStamp(userDataDir) {
  fs.writeFileSync(path.join(moduleDir(userDataDir), STAMP_NAME), ENGINE_VERSION, 'utf8');
}

/** 只认 Linux 上的 ELF：包里带的是 Linux 二进制，别的平台别误判成可用 */
function binaryUsable(binPath) {
  if (!binPath || process.platform !== 'linux' || !fs.existsSync(binPath)) return false;
  try {
    const fd = fs.openSync(binPath, 'r');
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    fs.closeSync(fd);
    return head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46;
  } catch (_) {
    return false;
  }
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
 * 原生二进制优先：有 eggy-dl 就直接用，完全不碰 python。
 * 没有二进制才退回 python3 + 源码，并检查 pip 依赖。
 *
 * @param {string} userDataDir
 * @returns {{available:boolean, mode:string, binary:string, python:string, script:string, cap:number, reason:string, installed:boolean, deps:string[]}}
 */
function status(userDataDir) {
  if (cached && cached.dir === userDataDir) return cached.info;

  const binary = installedBinary(userDataDir);
  const script = userDataDir ? installedScript(userDataDir) : '';
  // 原生二进制也要认版本戳，否则升级后老引擎一直顶着用
  const hasBinary = binaryUsable(binary) && readStamp(userDataDir) === ENGINE_VERSION;
  // 老版本释放的引擎不认新的命令行参数，靠版本戳强制重新铺一遍
  const installed = Boolean(script && fs.existsSync(script) && readStamp(userDataDir) === ENGINE_VERSION);

  if (hasBinary) {
    const info = {
      available: true,
      mode: 'native',
      binary,
      python: '',
      script,
      installed: true,
      cap: 256,
      reason: '',
      deps: []
    };
    cached = { dir: userDataDir, info };
    return info;
  }

  const python = findPython();
  const deps = python && installed ? missingDeps(python) : REQUIRED_PY.slice();
  const available = Boolean(python && installed && deps.length === 0);

  let reason = '';
  if (!installed) reason = fs.existsSync(script) ? '引擎版本过旧，需重新安装' : '模块未安装';
  else if (!python) reason = '缺少 python3';
  else if (deps.length) reason = '缺少依赖 ' + deps.join(' ');

  const info = {
    available,
    mode: 'python',
    binary: '',
    python,
    script,
    installed,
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
  // 复制过来可执行位可能丢，丢了就 spawn 不了；原生引擎本来就不需要 python
  const bin = path.join(dir, BIN_NAME);
  if (fs.existsSync(bin)) {
    try {
      fs.chmodSync(bin, 0o755);
    } catch (_) {}
  }
  writeStamp(userDataDir);
  return refresh(userDataDir);
}

/** 从用户选的 zip 里整包解压到 userData/downloader */
function installFromZip(userDataDir, zipPath) {
  const buf = fs.readFileSync(zipPath);
  const files = extractAll(buf);
  const names = files.map((f) => f.name.replace(/\\/g, '/').replace(/^\.\//, ''));
  const hasBinary = names.some((n) => n === BIN_NAME);
  if (!hasBinary && !names.some((n) => n.endsWith('ghost/run.py'))) {
    throw new Error('zip 里既没有 ' + BIN_NAME + ' 也没有 ghost/run.py');
  }
  const dir = moduleDir(userDataDir);
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < files.length; i += 1) {
    const rel = names[i];
    if (!rel || rel.endsWith('/')) continue;
    const dest = path.join(dir, rel);
    if (!dest.startsWith(dir)) continue; // 防目录穿越
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, files[i].data);
    if (rel === BIN_NAME) {
      try {
        fs.chmodSync(dest, 0o755);
      } catch (_) {}
    }
  }
  writeStamp(userDataDir);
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

/** 给引擎补齐 pip 依赖：先走清华镜像，失败再回官方源；PEP 668 环境自动加 --break-system-packages */
function installDeps(userDataDir) {
  const info = refresh(userDataDir);
  if (!info.python) throw new Error('缺少 python3');
  const mirror = 'https://pypi.tuna.tsinghua.edu.cn/simple';
  const base = ['-m', 'pip', 'install', '--user', '--disable-pip-version-check', ...REQUIRED_PY];
  const attempts = [
    [...base, '-i', mirror],
    [...base, '-i', mirror, '--break-system-packages'],
    [...base],
    [...base, '--break-system-packages']
  ];
  let last = '';
  for (const args of attempts) {
    try {
      execFileSync(info.python, args, { timeout: 300000, encoding: 'utf8' });
      last = '';
      break;
    } catch (e) {
      last = String(e.stderr || e.message || '');
      if (!/externally-managed|break-system-packages|network|timed out|ConnectionError|ReadTimeout/i.test(last)) {
        break;
      }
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

/* ---------------- 原始事件调试 ---------------- */

const rawDebug = () => process.env.APPDOCK_DL_DEBUG === '1';

function openDebugLog(userDataDir) {
  if (!rawDebug()) return '';
  try {
    const dir = path.join(userDataDir || '.', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return path.join(dir, 'dl-raw-' + stamp + '.jsonl');
  } catch (_) {
    return '';
  }
}

/**
 * 用引擎下载，onProgress 回调格式与内置引擎一致。
 * 分片阈值 64KB（上游下限）：剩余区间超过 64KB 就允许再切一刀。
 * 原生二进制存在时不需要 python 解释器。
 */
function download(url, dest, opts = {}) {
  const { threads = 8, onProgress, signal, userDataDir, splitKb = 64, accel = true } = opts;
  const info = status(userDataDir);
  if (!info.available) {
    return Promise.reject(new Error('下载模块未就绪：' + (info.reason || '未知')));
  }
  const native = info.mode === 'native';

  return new Promise((resolve, reject) => {
    const tail = [
      '--url', url,
      '--out', dest,
      '--threads', String(threads),
      '--split-kb', String(Math.max(64, Number(splitKb) || 64))
    ];
    // 自动提速会不停把慢分片再切碎，星火那种按 IP 限并发的源上越切越堵
    if (!accel) tail.push('--no-accel');
    const logLevel = String(process.env.APPDOCK_DL_LOG_LEVEL || '').trim();
    if (rawDebug() && logLevel) tail.push('--log-level', logLevel);
    const args = native ? tail : [info.script, ...tail];
    const dbgLog = openDebugLog(userDataDir);
    const initialRawDebug = rawDebug();
    const dbg = (s) => {
      if (!initialRawDebug) return;
      const text = String(s);
      if (logger.enabled) {
        for (const line of text.split('\n')) if (line.trim()) logger.write('engine', 'RAW', [line]);
      } else {
        try {
          process.stdout.write(text);
        } catch (_) {}
      }
      if (dbgLog) {
        try {
          fs.appendFileSync(dbgLog, text);
        } catch (_) {}
      }
    };
    let child;
    try {
      child = spawn(native ? info.binary : info.python, args, {
        env: {
          ...process.env,
          PYTHONUNBUFFERED: '1',
          PYTHONIOENCODING: 'utf-8',
          LC_ALL: 'C.UTF-8',
          // 关掉自动提速时也关掉慢片再切：限流源上它只会把连接数往上爬
          EGGY_NO_REASSIGN: accel ? '0' : '1'
        }
      });
    } catch (e) {
      reject(e);
      return;
    }

    // 这一行是自证：跑的是哪个文件、每条参数是什么，一眼能看出走没走引擎
    dbg(
      '[dl] ' +
        (native ? info.binary : info.python) +
        ' ' +
        args.map((a) => (/[\s"]/.test(a) ? '"' + a + '"' : a)).join(' ') +
        '\n'
    );
    if (dbgLog) dbg('[dl] raw log: ' + dbgLog + '\n');

    const startedAt = Date.now();
    let buf = '';
    let parts = threads;
    let total = 0;
    let got = 0;
    let splitCount = 0;
    let failed = '';
    let stalled = false;

    // 引擎自己也有读超时，这里再加一道：60 秒没有进度事件就判死，
    // 免得子进程挂在那儿，上层安装流程永远等不到结果。
    let lastEvent = Date.now();
    const watchdog = setInterval(() => {
      if (Date.now() - lastEvent <= 60000) return;
      stalled = true;
      try {
        child.kill('SIGKILL');
      } catch (_) {}
    }, 5000);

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
      lastEvent = Date.now();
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

    // 原样透传，不过滤不改写：解析逻辑照旧走上面的监听器
    if (initialRawDebug) {
      const lv = String(process.env.APPDOCK_DL_LOG_LEVEL || 'info').toLowerCase();
      const traceJson = lv === 'info' || lv === 'debug' || lv === 'trace';
      if (traceJson) child.stdout.on('data', (c) => dbg(c.toString()));
      child.stderr.on('data', (c) => dbg(c.toString()));
    }

    child.on('error', (e) => {
      clearInterval(watchdog);
      reject(e);
    });
    child.on('close', (code) => {
      clearInterval(watchdog);
      if (signal) signal.removeEventListener('abort', onAbort);
      dbg('[dl] exit ' + code + (code ? ' · ' + (failed || '无错误输出') : '') + '\n');
      if (code === 0) {
        let size = 0;
        try {
          size = fs.statSync(dest).size;
        } catch (_) {}
        const bytes = size || got || total;
        if (onProgress) onProgress({ got: bytes, total: bytes, speed: 0, parts, done: true });
        resolve({
          bytes,
          parts,
          seconds: Math.max(0.1, (Date.now() - startedAt) / 1000),
          engine: native ? 'native' : 'python',
          splits: splitCount
        });
      } else if (stalled) {
        reject(new Error('下载停滞：60 秒没有进度，已中止，重试即可'));
      } else {
        reject(new Error(failed || '下载模块退出码 ' + code));
      }
    });
  });
}

/** 最新 Release 里那个下载引擎 zip 的地址 */
async function latestZipUrl() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(RELEASE_API, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'appdock', Accept: 'application/vnd.github+json' }
    });
    if (!res.ok) throw new Error('获取版本信息失败 HTTP ' + res.status);
    const rel = await res.json();
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const zips = assets.filter((a) => /\.zip$/i.test(String(a.name || '')));
    const pick =
      zips.find((a) => /downloader|eggy-dl/i.test(String(a.name || ''))) || zips[0] || null;
    if (!pick) throw new Error('最新版本里没挂下载引擎 zip');
    return String(pick.browser_download_url || '');
  } finally {
    clearTimeout(timer);
  }
}

/** 拉一个文件到临时目录，带进度回调 */
async function fetchToFile(url, dest, onLog) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 180000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'appdock' } });
    if (!res.ok) throw new Error('下载失败 HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(dest, buf);
    if (onLog) onLog('· 已取到 ' + (buf.length / 1048576).toFixed(1) + ' MB\n');
    return dest;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 一键安装/修复引擎：先释放随包那份（deb 里自带原生二进制，纯本地解压，不碰 python），
 * 随包没有或不完整时才去 Release 拉 zip。全程不需要用户挑文件。
 */
async function autoInstall(userDataDir, opts = {}) {
  const log = opts.onLog || (() => {});
  let info = refresh(userDataDir);
  if (info.available) {
    log('✓ 引擎已就绪（' + (info.mode === 'native' ? '原生' : 'python') + '），无需安装\n');
    return info;
  }

  try {
    log('› 释放随包引擎…\n');
    info = install(userDataDir);
    if (info.available) {
      log('✓ 引擎就绪（' + (info.mode === 'native' ? '原生' : 'python') + '），上限 ' + info.cap + '\n');
      return info;
    }
    log('· 随包这份不完整：' + (info.reason || '未知') + '\n');
  } catch (err) {
    log('· 随包释放失败：' + String((err && err.message) || err) + '\n');
  }

  log('› 从发布页拉取引擎 zip…\n');
  const zipUrl = await latestZipUrl();
  const tmp = path.join(os.tmpdir(), 'eggy-downloader-' + Date.now() + '.zip');
  await fetchToFile(zipUrl, tmp, log);
  try {
    info = installFromZip(userDataDir, tmp);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (_) {}
  }
  if (!info.available) throw new Error('引擎已解压但仍不可用：' + (info.reason || '未知'));
  log('✓ 引擎就绪（' + (info.mode === 'native' ? '原生' : 'python') + '），上限 ' + info.cap + '\n');
  return info;
}

module.exports = {
  status,
  refresh,
  install,
  autoInstall,
  installFromZip,
  installDeps,
  uninstall,
  download,
  moduleDir,
  installedScript,
  installedBinary
};
