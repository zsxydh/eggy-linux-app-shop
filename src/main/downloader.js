'use strict';

const fetcher = require('./fetcher');
const py = require('./pyDownloader');

const userData = () => process.env.APPDOCK_USERDATA || '';

// 模块可用 256，不可用就只能 8
function cap() {
  return py.status(userData()).cap;
}

function moduleStatus() {
  return py.status(userData());
}

function refresh(dir) {
  return py.refresh(dir || userData());
}

function install(dir) {
  return py.install(dir || userData());
}

function installFromZip(dir, zipPath) {
  return py.installFromZip(dir || userData(), zipPath);
}

function uninstall(dir) {
  return py.uninstall(dir || userData());
}

/**
 * 统一下载入口。
 *  模块就绪 → Python 引擎，连接数按设置放开到 1–256
 *  模块缺失 → 内置引擎单线程，不硬撑并发
 */
async function download(url, dest, opts = {}) {
  const want = Math.max(0, Math.floor(Number(opts.connections) || 0));
  const info = py.status(userData());

  if (info.available) {
    // want=0 表示超高速被关掉，退回单线程
    const threads = want ? Math.max(1, Math.min(want, info.cap)) : 1;
    try {
      return await py.download(url, dest, {
        threads,
        onProgress: opts.onProgress,
        signal: opts.signal,
        userDataDir: userData()
      });
    } catch (err) {
      if (opts.signal && opts.signal.aborted) throw err;
      if (opts.onLog) opts.onLog('› 模块引擎失败，本次改用单线程重下：' + (err && err.message) + '\n');
    }
  } else if (opts.onLog) {
    opts.onLog('› 未安装下载模块，本次单线程下载\n');
  }

  const r = await fetcher.download(url, dest, {
    connections: 1,
    onProgress: opts.onProgress,
    signal: opts.signal
  });
  return { ...r, engine: 'builtin' };
}

module.exports = {
  download,
  cap,
  moduleStatus,
  refresh,
  install,
  installFromZip,
  uninstall
};
