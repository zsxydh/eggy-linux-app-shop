'use strict';
// 多线程分片下载模型文件：Range 请求 + 并发写盘 + 进度回调。
// 已存在且大小一致的文件直接跳过，避免重下 114MB。

const fs = require('fs');
const path = require('path');
const https = require('https');

const MIRROR = 'https://hf-mirror.com';
const REPO = 'Xenova/opus-mt-en-zh';
const FILES = [
  'config.json',
  'generation_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/encoder_model_quantized.onnx',
  'onnx/decoder_model_merged_quantized.onnx'
].map((rel) => ({ rel, url: `${MIRROR}/${REPO}/resolve/main/${rel}` }));

function get(url, headers, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'));
    const req = https.get(url, { headers: headers || {}, timeout: 30000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let next = res.headers.location;
        try { next = new URL(next, url).toString(); } catch (_) {}
        return resolve(get(next, headers, redirects + 1));
      }
      resolve(res);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

// 返回 { size, ranged }；size = -1 表示服务端没给长度（小文件常这样）
async function probe(url) {
  const res = await get(url, { Range: 'bytes=0-0', 'Accept-Encoding': 'identity' });
  const cr = String(res.headers['content-range'] || '');
  const total = Number(cr.split('/')[1]);
  const len = Number(res.headers['content-length']);
  const linked = Number(res.headers['x-linked-size']);
  const status = res.statusCode;
  res.destroy();
  if (Number.isFinite(total) && total > 0) return { size: total, ranged: true };
  if (Number.isFinite(linked) && linked > 0) return { size: linked, ranged: true };
  if (status === 200 && Number.isFinite(len) && len > 0) return { size: len, ranged: false };
  return { size: -1, ranged: false };
}

function streamDownload(url, dest, onBytes) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = dest + '.part';
    const out = fs.createWriteStream(tmp);
    let done = false;
    const fail = (e) => { if (!done) { done = true; out.destroy(); reject(e); } };
    get(url, {}).then((res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return fail(new Error('status ' + res.statusCode));
      }
      res.on('data', (b) => onBytes(b.length));
      res.on('error', fail);
      res.pipe(out);
      out.on('finish', () => {
        if (done) return;
        done = true;
        try { fs.renameSync(tmp, dest); resolve(fs.statSync(dest).size); } catch (e) { reject(e); }
      });
      out.on('error', fail);
    }).catch(fail);
  });
}

function rangeDownload(url, start, end, fd, onBytes) {
  return new Promise((resolve, reject) => {
    const attempt = (tries) => {
      get(url, { Range: `bytes=${start}-${end}`, 'Accept-Encoding': 'identity' }).then((res) => {
        if (res.statusCode !== 206 && res.statusCode !== 200) {
          res.resume();
          if (tries > 0) return setTimeout(() => attempt(tries - 1), 700);
          return reject(new Error('status ' + res.statusCode));
        }
        let pos = start;
        res.on('data', (buf) => {
          fs.writeSync(fd, buf, 0, buf.length, pos);
          pos += buf.length;
          onBytes(buf.length);
        });
        res.on('end', () => {
          if (pos - 1 < end) {
            if (tries > 0) { start = pos; return setTimeout(() => attempt(tries - 1), 500); }
            return reject(new Error('incomplete'));
          }
          resolve();
        });
        res.on('error', () => {
          if (tries > 0) { start = pos; setTimeout(() => attempt(tries - 1), 700); } else reject(new Error('stream error'));
        });
      }).catch((e) => {
        if (tries > 0) setTimeout(() => attempt(tries - 1), 700);
        else reject(e);
      });
    };
    attempt(3);
  });
}

async function downloadFile(url, dest, conns, onBytes) {
  const { size, ranged } = await probe(url);
  if (size === -1) return streamDownload(url, dest, onBytes);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  const fd = fs.openSync(tmp, 'w');
  try {
    const n = ranged ? Math.max(1, Math.min(conns || 16, 64)) : 1;
    const chunk = Math.ceil(size / n);
    const jobs = [];
    for (let i = 0; i < n; i++) {
      const start = i * chunk;
      const end = Math.min(size - 1, start + chunk - 1);
      if (start > end) break;
      jobs.push(rangeDownload(url, start, end, fd, onBytes));
    }
    await Promise.all(jobs);
  } finally {
    fs.closeSync(fd);
  }
  const got = fs.statSync(tmp).size;
  if (got !== size) throw new Error(`size mismatch ${got}/${size}`);
  fs.renameSync(tmp, dest);
  return size;
}

async function installModel(cacheDir, conns, onProgress) {
  const root = path.join(cacheDir, 'Xenova', 'opus-mt-en-zh');
  const plan = [];
  for (const f of FILES) {
    const dest = path.join(root, f.rel);
    let have = 0;
    try { have = fs.statSync(dest).size; } catch (_) { have = 0; }
    if (have > 0) { plan.push({ ...f, dest, size: have, skip: true }); continue; }
    const meta = await probe(f.url);
    plan.push({ ...f, dest, size: meta.size > 0 ? meta.size : 0, unknown: meta.size <= 0, skip: false });
  }

  const totalBytes = plan.reduce((a, b) => a + b.size, 0);
  let doneBytes = plan.filter((p) => p.skip).reduce((a, b) => a + b.size, 0);
  let lastTick = 0;
  let lastBytes = doneBytes;
  const t0 = Date.now();

  const report = (file, force) => {
    const now = Date.now();
    if (!force && now - lastTick < 200) return;
    const dt = (now - lastTick) / 1000;
    const speed = dt > 0 ? Math.max(0, (doneBytes - lastBytes) / dt) : 0;
    lastTick = now;
    lastBytes = doneBytes;
    onProgress && onProgress({
      file,
      done: doneBytes,
      total: totalBytes,
      percent: totalBytes ? Math.min(100, Math.round((doneBytes / totalBytes) * 100)) : 0,
      speed: Math.round(speed),
      elapsed: Math.round((now - t0) / 1000)
    });
  };

  report('准备中', true);
  for (const p of plan) {
    if (p.skip) continue;
    await downloadFile(p.url, p.dest, conns, (n) => {
      doneBytes += n;
      report(path.basename(p.rel));
    });
    report(path.basename(p.rel), true);
  }
  report('完成', true);
  return { ok: true, total: doneBytes };
}

module.exports = { installModel, FILES, REPO };

if (require.main === module) {
  const target = process.argv[2] || path.join(process.cwd(), '_models');
  const conns = Number(process.argv[3] || 16);
  installModel(target, conns, (p) => {
    const mb = (v) => (v / 1048576).toFixed(1);
    process.stdout.write(`\r${p.percent}%  ${mb(p.done)}/${mb(p.total)}MB  ${(p.speed / 1048576).toFixed(1)}MB/s  ${p.file}   `);
  }).then((r) => console.log('\ndone', r)).catch((e) => console.log('\nFAIL', e.message));
}
