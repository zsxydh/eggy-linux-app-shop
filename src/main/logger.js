'use strict';

/**
 * 整个应用的统一调试日志。
 *
 * 只有带 --debug-dl 启动时才生效：把主进程、渲染进程、子进程（下载引擎、
 * apt/dpkg/pkexec）以及各模块自己 console 出来的东西，统一成一行一条，
 * 同时打到终端和 logs/app-<时间>.log。
 *
 * 平时一律走原样 console，不拦、不落盘，避免正常使用时长出一堆文件。
 */

const fs = require('node:fs');
const path = require('node:path');

let enabled = false;
let logFile = '';
let stream = null;

const pad = (n, w = 2) => String(n).padStart(w, '0');

function stamp() {
  const d = new Date();
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
  );
}

function flat(v) {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`;
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v);
    } catch (_) {
      return String(v);
    }
  }
  return String(v);
}

function write(tag, level, args) {
  if (!enabled) return;
  const text = Array.isArray(args) ? args.map(flat).join(' ') : flat(args);
  const line = `[${stamp()}] ${String(level).padEnd(5)} [${tag}] ${text}\n`;
  try {
    process.stdout.write(line);
  } catch (_) {}
  if (stream) {
    try {
      stream.write(line);
    } catch (_) {}
  }
}

function hookConsole() {
  const map = [
    ['log', 'INFO'],
    ['info', 'INFO'],
    ['warn', 'WARN'],
    ['error', 'ERROR'],
    ['debug', 'DEBUG'],
    ['trace', 'TRACE']
  ];
  for (const [name, level] of map) {
    const original = console[name] ? console[name].bind(console) : null;
    console[name] = (...args) => {
      write('main', level, args);
      // 出错时顺手保留原生输出，免得栈被吃掉
      if (!enabled && original) original(...args);
    };
  }
}

function hookProcess() {
  process.on('uncaughtException', (e) => write('main', 'FATAL', ['未捕获异常：', e]));
  process.on('unhandledRejection', (e) => write('main', 'FATAL', ['未处理的 Promise 拒绝：', e]));
}

/**
 * 开启日志。userDataDir 传 AppDock 的 userData 目录。
 * @returns {string} 本次日志文件路径
 */
function start(userDataDir) {
  if (enabled) return logFile;
  enabled = true;
  try {
    const dir = path.join(userDataDir || '.', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    logFile = path.join(dir, 'app-' + new Date().toISOString().replace(/[:.]/g, '-') + '.log');
    stream = fs.createWriteStream(logFile, { flags: 'a' });
  } catch (_) {
    logFile = '';
  }
  hookConsole();
  hookProcess();
  return logFile;
}

module.exports = {
  start,
  write,
  get file() {
    return logFile;
  },
  get enabled() {
    return enabled;
  }
};
