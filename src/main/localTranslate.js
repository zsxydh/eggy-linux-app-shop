'use strict';
// 翻译跑在独立 worker 线程里，主进程只做消息收发，滑多快都不会卡 UI。
// 库和模型都在可选组件 ~/.eggy/components/translate 里，没装就干脆不翻。

const path = require('path');
const { Worker } = require('worker_threads');
const components = require('./components');

let worker = null;
let seq = 0;
const pending = new Map();

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(path.join(__dirname, 'translateWorker.mjs'));
  worker.on('message', (m) => {
    const job = pending.get(m.id);
    if (!job) return;
    pending.delete(m.id);
    clearTimeout(job.timer);
    if (m.error) job.reject(new Error(m.error));
    else job.resolve(m.zh);
  });
  worker.on('error', (err) => {
    for (const job of pending.values()) {
      clearTimeout(job.timer);
      job.reject(err);
    }
    pending.clear();
    worker = null;
  });
  worker.on('exit', () => {
    worker = null;
  });
  return worker;
}

function translateLocal(text) {
  const src = String(text || '').trim();
  if (!src) return Promise.resolve(null);
  const st = components.status('translate');
  // 组件没装就当没有本地翻译，调用方会退到在线通道
  if (!st.ready) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let w;
    try {
      w = ensureWorker();
    } catch (err) {
      return reject(err);
    }
    const id = ++seq;
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error('翻译超时'));
      }
    }, 120000);
    pending.set(id, { resolve, reject, timer });
    w.postMessage({
      id,
      text: src,
      entry: components.entryOf('translate'),
      modelDir: components.modelDirOf('translate')
    });
  });
}

module.exports = { translateLocal };
