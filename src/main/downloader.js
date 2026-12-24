'use strict';

/**
 * 统一下载入口。只认 Ghost 引擎（downloader/ghost，带 Nuitka 原生二进制时不需要 python）。
 *
 * 内置 JS 引擎已经删掉了：它跑不过一二十 MB/s，也没有断点续传，
 * 留着只会让人分不清到底走的哪套。现在引擎没就绪就直接报错，不给静默降级。
 */

const py = require('./pyDownloader');

const userData = () => process.env.APPDOCK_USERDATA || '';

/**
 * 星火 CDN 对同一 IP 的并发连接有硬上限，超了不报错、只是把连接排住，
 * 于是速度从几十兆掉到两三兆，慢分片再被切成更小的片，越切越堵，
 * 最后某个小区间反复失败、整单中止。实测 16 线程 + 512KB 分片最稳，
 * 所以这条域名不走用户的连接数设置，固定按这套参数跑。
 */
const SPARK_HOSTS = ['d.spark-app.store'];
const SPARK_TUNE = { threads: 16, splitKb: 512, accel: false };

function isSpark(url) {
  try {
    const host = new URL(String(url)).hostname.toLowerCase();
    return SPARK_HOSTS.some((h) => host === h || host.endsWith('.' + h));
  } catch (_) {
    return false;
  }
}

// 引擎上限：原生或依赖齐全时 256，未就绪时 0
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

function autoInstall(dir, opts) {
  return py.autoInstall(dir || userData(), opts || {});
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
 * 下载。引擎没就绪就抛错，不做任何降级。
 * 第一行日志固定写清楚这次是原生还是 python、开了几条连接。
 */
async function download(url, dest, opts = {}) {
  const spark = isSpark(url);
  const want = spark ? SPARK_TUNE.threads : Math.max(0, Math.floor(Number(opts.connections) || 0));
  const splitKb = spark ? SPARK_TUNE.splitKb : Math.max(64, Math.floor(Number(opts.splitKb) || 64));
  const info = py.status(userData());
  const say = (t) => {
    if (opts.onLog) opts.onLog(t);
  };

  if (!info.available) {
    throw new Error(
      '下载引擎未就绪：' +
        (info.reason || '未知') +
        '（设置 → 多线程下载模块 → 安装或修复模块）'
    );
  }

  // want=0 表示超高速被关掉，退回单线程
  const threads = want ? Math.max(1, Math.min(want, info.cap)) : 1;
  say(
    `[py] Ghost 引擎 · ${threads} 线程 · ${info.mode === 'native' ? '原生' : info.python}` +
      (spark ? ` · 星火源固定 ${threads}/${splitKb}KB` : '') +
      '\n'
  );

  const r = await py.download(url, dest, {
    threads,
    splitKb,
    accel: spark ? SPARK_TUNE.accel : true,
    onProgress: opts.onProgress,
    signal: opts.signal,
    userDataDir: userData()
  });
  process.env.APPDOCK_LAST_ENGINE = 'py';
  return r;
}

module.exports = {
  download,
  cap,
  moduleStatus,
  refresh,
  install,
  autoInstall,
  installFromZip,
  installDeps,
  uninstall
};
