#!/usr/bin/env node
'use strict';

/**
 * 多连接分片下载 vs 单连接，实测同一个文件在不同并发下的真实吞吐
 *   node scripts/bench-multi.js <url> 1 8 32 64
 * 用来判断「多线程下载」在这个网络上到底值不值
 */

const url = process.argv[2];
const plan = process.argv.slice(3).map(Number).filter((n) => n > 0);
if (!url || !plan.length) {
  console.error('用法: node scripts/bench-multi.js <url> 1 8 32');
  process.exit(1);
}

async function fetchPart(start, end) {
  const res = await fetch(url, {
    headers: { Range: `bytes=${start}-${end}` },
    redirect: 'follow'
  });
  if (res.status !== 206 && res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  return buf.byteLength;
}

async function run(parts) {
  const head = await fetch(url, { method: 'HEAD', redirect: 'follow' });
  const len = Number(head.headers.get('content-length'));
  const ranges = head.headers.get('accept-ranges');
  if (!len) throw new Error('拿不到 content-length');

  const t0 = Date.now();
  let got = 0;
  const chunk = Math.floor(len / parts);
  const jobs = [];
  for (let i = 0; i < parts; i += 1) {
    const start = i * chunk;
    const end = i === parts - 1 ? len - 1 : start + chunk - 1;
    jobs.push(fetchPart(start, end).then((n) => { got += n; }));
  }
  await Promise.all(jobs);
  const sec = (Date.now() - t0) / 1000;
  return {
    parts,
    mb: got / 1048576,
    sec,
    mbs: got / 1048576 / sec,
    ranges
  };
}

(async () => {
  console.log(`目标 ${url}`);
  for (const p of plan) {
    try {
      const r = await run(p);
      console.log(
        `${String(p).padStart(3)} 连接  ${r.mb.toFixed(1)} MB  ${r.sec.toFixed(2)} s  ${r.mbs.toFixed(2)} MB/s  (accept-ranges: ${r.ranges})`
      );
    } catch (err) {
      console.log(`${String(p).padStart(3)} 连接  失败 ${err.message}`);
    }
  }
})();
