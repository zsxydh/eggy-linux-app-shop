'use strict';

/**
 * 澶氳繛鎺ュ垎鐗囦笅杞? * 鍗曡繛鎺ュ湪杩欑被璺ㄥ閾捐矾涓婂父琚檺鍒板嚑鍗?KB/s锛屽紑鍑犲崄鏉¤繛鎺ヨ兘鐩存帴鍚冩弧甯﹀銆? * Node 鐨勫苟鍙戞槸寮傛 socket锛屼笉鏄嚎绋嬶細128 鏉¤繛鎺ョ害 8 MB 鍐呭瓨锛屾病鏈夐澶栬繘绋嬨€? *
 * 鐢ㄦ硶锛? *   const { download } = require('./fetcher');
 *   await download(url, dest, { connections: 0, onProgress, signal })
 *      connections 浼?0 琛ㄧず鎸夋枃浠跺ぇ灏忚嚜閫傚簲
 */

const fsp = require('node:fs/promises');

// 关键：必须用 Node 自带的 undici fetch。Chromium 的 net.fetch 对同一主机
// 最多只开 6 条 TCP，128 路分片请求全被塞进这 6 条里排队，多线程等于白开。
const nodeFetch = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;
let _netFallback = null;
try {
  const _e = require('electron');
  if (_e && _e.net && typeof _e.net.fetch === 'function') _netFallback = _e.net.fetch.bind(_e.net);
} catch (e) {}
const doFetch = nodeFetch || _netFallback;

const MB = 1048576;
const UA = 'AppDock/0.3';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 单次读多久没数据就判定这条连接已经半死。CDN 经常把连接放在那儿不发数据也不关，
// 没有这个超时就会永远停在 99% 不动。
const IDLE_MS = 20000;
// 整体多久没有任何进展就判定下载死了，别让界面一直转圈
const STALL_MS = 90000;

function withIdle(promise, ms = IDLE_MS) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('IDLE_TIMEOUT')), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/* 灏忔枃浠跺紑澶氳繛鎺ュ弽鑰屾洿鎱紙鎻℃墜寮€閿€ > 鏀剁泭锛夛紝鎸変綋绉喅瀹?*/
function autoConnections(size) {
  if (!size || size < 4 * MB) return 1;
  if (size < 16 * MB) return 8;
  if (size < 64 * MB) return 16;
  return 32;
}

async function probeSize(url, signal) {
  const tryHead = async () => {
    const res = await doFetch(url, { method: 'HEAD', redirect: 'follow', headers: { 'user-agent': UA }, signal });
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length')) || 0;
    const ranges = String(res.headers.get('accept-ranges') || '').toLowerCase();
    return { len, ranges: ranges === 'bytes' };
  };

  try {
    const head = await tryHead();
    if (head && head.len) return head;
  } catch (_) {
    /* 鏈変簺 CDN 涓嶈 HEAD锛岃惤鍒颁笅闈㈢殑 Range 鎺㈡祴 */
  }

  try {
    const res = await doFetch(url, {
      headers: { Range: 'bytes=0-0', 'user-agent': UA },
      redirect: 'follow',
      signal
    });
    if (res.status === 206) {
      const cr = res.headers.get('content-range') || '';
      const total = Number(String(cr).split('/')[1]) || 0;
      if (res.body) await res.body.cancel();
      if (total) return { len: total, ranges: true };
    }
    if (res.body) await res.body.cancel();
  } catch (_) {
    /* 蹇界暐锛岄€€鍥炲崟娴?*/
  }

  return { len: 0, ranges: false };
}

async function pullRange(fh, url, start, end, signal, state) {
  const total = end - start + 1;
  let attempt = 0;
  let written = 0;

  while (true) {
    let reader = null;
    try {
      const res = await doFetch(url, {
        headers: { Range: `bytes=${start + written}-${end}`, 'user-agent': UA },
        redirect: 'follow',
        signal
      });
      if (res.status === 429 || res.status === 503) {
        if (res.body) await res.body.cancel();
        throw new Error(`LIMIT_${res.status}`);
      }
      if (res.status !== 206) {
        if (res.body) await res.body.cancel();
        throw new Error(`HTTP_${res.status}`);
      }

      // 有些 CDN 会忽略起始偏移，回一段从别处开始的数据，必须核对
      const cr = String(res.headers.get('content-range') || '');
      const gotStart = Number((cr.match(/bytes\s+(\d+)-/i) || [])[1]);
      if (Number.isFinite(gotStart) && gotStart !== start + written) {
        if (res.body) await res.body.cancel();
        throw new Error('RANGE_MISMATCH');
      }

      reader = res.body.getReader();
      let pos = start + written;
      while (true) {
        const { done, value } = await withIdle(reader.read());
        if (done) break;
        if (!value || !value.length) continue;
        await fh.write(value, 0, value.length, pos);
        pos += value.length;
        written = pos - start;
        // 只累加真正落到新位置上的字节，重试不会重复计数
        state.got += value.length;
      }
      if (written !== total) throw new Error('SHORT_READ');
      return;
    } catch (err) {
      if (reader) {
        try {
          await reader.cancel();
        } catch (_) {}
        reader = null;
      }
      if (signal && signal.aborted) throw err;
      attempt += 1;
      if (attempt > 8) throw err;
      // 断点续传：不清零 written，下次从已写位置接着要
      const limited = /LIMIT_/.test(String(err && err.message));
      await sleep(limited ? 1200 * Math.min(attempt, 4) : 300 * attempt);
    }
  }
}

/**
 * @param {string} url
 * @param {string} dest
 * @param {{connections?:number, onProgress?:(p:{got:number,total:number,speed:number,parts:number})=>void, signal?:AbortSignal}} opts
 */
async function download(url, dest, opts = {}) {
  const started = Date.now();
  const { onProgress, signal } = opts;

  const { len, ranges } = await probeSize(url, signal);
  const wanted = opts.connections ? Math.min(opts.connections, 256) : autoConnections(len);
  // 每片至少 256KB，小文件不用硬凑 256 个分片，免得全是碎片请求
  const cap = len ? Math.max(1, Math.floor(len / (256 * 1024))) : 1;
  const parts = ranges && len ? Math.min(Math.max(1, wanted), cap) : 1;

  const state = { got: 0 };
  let timer = null;
  let lastTick = Date.now();
  let lastGot = 0;

  // 整体停滞看门狗：连着 90 秒一个字节都没多就主动收尾，别让安装流程挂死
  let stalled = false;
  const ctrl = new AbortController();
  const linkAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', linkAbort, { once: true });
  }
  let watchGot = -1;
  let watchAt = Date.now();
  const watchdog = setInterval(() => {
    if (state.got > watchGot) {
      watchGot = state.got;
      watchAt = Date.now();
      return;
    }
    if (Date.now() - watchAt > STALL_MS) {
      stalled = true;
      ctrl.abort();
    }
  }, 5000);

  if (onProgress) {
    timer = setInterval(() => {
      const now = Date.now();
      const speed = Math.max(0, ((state.got - lastGot) / MB) / Math.max(0.001, (now - lastTick) / 1000));
      lastTick = now;
      lastGot = state.got;
      onProgress({ got: state.got, total: len, speed, parts });
    }, 500);
  }

  const fh = await fsp.open(dest, 'w');
  try {
    if (parts <= 1) {
      const res = await doFetch(url, { redirect: 'follow', headers: { 'user-agent': UA }, signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      let pos = 0;
      while (true) {
        const { done, value } = await withIdle(reader.read());
        if (done) break;
        if (value && value.length) {
          await fh.write(value, 0, value.length, pos);
          pos += value.length;
          state.got = pos;
        }
      }
    } else {
      const chunk = Math.ceil(len / parts);
      const jobs = [];
      for (let i = 0; i < parts; i += 1) {
        const start = i * chunk;
        if (start >= len) break;
        const end = Math.min(start + chunk - 1, len - 1);
        jobs.push(pullRange(fh, url, start, end, ctrl.signal, state));
      }
      try {
        await Promise.all(jobs);
      } catch (err) {
        if (signal && signal.aborted) throw err;
        if (stalled) throw new Error('下载停滞：连接长时间没有数据，已中断，重试即可');
        // 分片彻底失败时退回单连接重下一遍，宁可慢也别整单作废
        if (onProgress) onProgress({ got: 0, total: len, speed: 0, parts: 1 });
        state.got = 0;
        const res = await doFetch(url, { redirect: 'follow', headers: { 'user-agent': UA }, signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.getReader();
        let pos = 0;
        while (true) {
          const { done, value } = await withIdle(reader.read());
          if (done) break;
          if (!value || !value.length) continue;
          await fh.write(value, 0, value.length, pos);
          pos += value.length;
          state.got = pos;
        }
      }
    }
  } finally {
    clearInterval(watchdog);
    if (timer) clearInterval(timer);
    await fh.close();
    if (signal) signal.removeEventListener('abort', linkAbort);
  }

  const bytes = state.got;
  if (len && bytes !== len) throw new Error(`下载不完整：${bytes}/${len}`);
  if (onProgress) onProgress({ got: bytes, total: len || bytes, speed: bytes / MB / ((Date.now() - started) / 1000), parts, done: true });

  return { bytes, parts, seconds: (Date.now() - started) / 1000 };
}

module.exports = { download, autoConnections, probeSize };

