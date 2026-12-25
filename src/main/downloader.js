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
 * 只有星火 CDN 需要特别对待：它按 IP 限并发，超了不报错、只是把连接排住，
 * 表现就是速度掉到 0 到 2 MB/s、卡在 99% 不动。上限默认 32 条，可在设置里
 * 单独改（方便拿这个源做激进测试）；其余源一律按设置里的全局值走。
 */
const SPARK_TUNE = {
  label: '星火源',
  hosts: ['d.spark-app.store'],
  maxThreads: 32,
  splitKb: 512,
  accel: false
};

function tuneFor(url) {
  let host = '';
  try {
    host = new URL(String(url)).hostname.toLowerCase();
  } catch (_) {
    return null;
  }
  const hit = SPARK_TUNE.hosts.some((h) => host === h || host.endsWith('.' + h));
  return hit ? SPARK_TUNE : null;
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
  const tune = tuneFor(url);
  // 星火只压上限，用户设得更小就按用户的；其它源完全按全局设置
  const globalWant = Math.max(0, Math.floor(Number(opts.connections) || 0));
  const sparkMax = Math.max(1, Math.floor(Number(opts.sparkThreads) || 0) || SPARK_TUNE.maxThreads);
  const want = tune && globalWant ? Math.min(globalWant, sparkMax) : globalWant;
  const splitKb = tune ? tune.splitKb : Math.max(64, Math.floor(Number(opts.splitKb) || 64));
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
      (tune ? ` · ${tune.label}封顶 ${sparkMax}/${splitKb}KB` : '') +
      '\n'
  );

  const r = await py.download(url, dest, {
    threads,
    splitKb,
    accel: tune ? tune.accel : true,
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
