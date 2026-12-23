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

function installDeps(dir) {
  return py.installDeps(dir || userData());
}

function uninstall(dir) {
  return py.uninstall(dir || userData());
}

/**
 * 统一下载入口。
 *  模块就绪 → Python 引擎，连接数按设置放开到 1–256
 *  模块缺失 → 内置引擎单线程，不硬撑并发
 * 第一行日志一定会写清楚这次是哪个引擎，别让人靠猜。
 */
async function download(url, dest, opts = {}) {
  const want = Math.max(0, Math.floor(Number(opts.connections) || 0));
  const splitKb = Math.max(64, Math.floor(Number(opts.splitKb) || 64));
  const info = py.status(userData());
  const say = (t) => {
    if (opts.onLog) opts.onLog(t);
  };

  if (info.available) {
    // want=0 表示超高速被关掉，退回单线程
    const threads = want ? Math.max(1, Math.min(want, info.cap)) : 1;
    say(`[py] Ghost 引擎 · ${threads} 线程 · ${info.python}\n`);
    try {
      const r = await py.download(url, dest, {
        threads,
        splitKb,
        onProgress: opts.onProgress,
        signal: opts.signal,
        userDataDir: userData()
      });
      process.env.APPDOCK_LAST_ENGINE = 'py';
      return r;
    } catch (err) {
      if (opts.signal && opts.signal.aborted) throw err;
      say(`[js] 模块引擎出错，改用内置 JS（${threads} 连接）重下：${(err && err.message) || err}\n`);
      const retry = await fetcher.download(url, dest, {
        connections: threads,
        onProgress: opts.onProgress,
        signal: opts.signal
      });
      process.env.APPDOCK_LAST_ENGINE = 'js(fallback)';
      return { ...retry, engine: 'builtin' };
    }
  }

  // 没装模块就是单线程，别偷偷开并发
  const n = 1;
  if (info.reason) say(`[js] 内置 JS 引擎 · 1 连接 · 模块不可用（${info.reason}）\n`);
  else say('[js] 内置 JS 引擎 · 1 连接\n');

  const r = await fetcher.download(url, dest, {
    connections: n,
    onProgress: opts.onProgress,
    signal: opts.signal
  });
  process.env.APPDOCK_LAST_ENGINE = 'js';
  return { ...r, engine: 'builtin' };
}

module.exports = {
  download,
  cap,
  moduleStatus,
  refresh,
  install,
  installFromZip,
  installDeps,
  uninstall
};
