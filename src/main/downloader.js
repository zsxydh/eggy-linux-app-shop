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

/**
 * 统一下载入口：连接数超过 8 且模块就绪时走 Python 引擎，
 * 否则回退内置引擎。回退时会把原因写进日志，不让用户蒙着。
 */
async function download(url, dest, opts = {}) {
  const want = Math.max(0, Math.floor(Number(opts.connections) || 0));
  const info = py.status(userData());
  const hardCap = info.cap;
  const effective = want ? Math.max(1, Math.min(want, hardCap)) : 0;

  if (want > 8 && info.available) {
    try {
      const r = await py.download(url, dest, {
        threads: effective,
        onProgress: opts.onProgress,
        signal: opts.signal,
        userDataDir: userData()
      });
      return r;
    } catch (err) {
      if (opts.signal && opts.signal.aborted) throw err;
      if (opts.onLog) opts.onLog('› 模块引擎失败，回退内置引擎：' + (err && err.message) + '\n');
    }
  } else if (want > 8 && !info.available && opts.onLog) {
    opts.onLog('› 未装下载模块，本次按 8 连接下载（设置里可安装模块解锁 256）\n');
  }

  const r = await fetcher.download(url, dest, {
    connections: effective,
    onProgress: opts.onProgress,
    signal: opts.signal
  });
  return { ...r, engine: 'builtin' };
}

module.exports = { download, cap, moduleStatus, refresh };
