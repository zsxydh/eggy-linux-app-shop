#!/usr/bin/env node
'use strict';

/**
 * 验证分片下载：下载 13 MB 的 flathub summary，比对字节数并报速度
 *   node scripts/test-fetcher.js [url] [connections]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { download } = require('../src/main/fetcher');

const url = process.argv[2] || 'https://dl.flathub.org/repo/summary';
const conn = Number(process.argv[3] || 0);
const dest = path.join(os.tmpdir(), `appdock-fetcher-${Date.now()}.bin`);

(async () => {
  console.log(`目标 ${url}`);
  console.log(`并发 ${conn || '自适应'}`);
  try {
    const r = await download(url, dest, {
      connections: conn,
      onProgress: (p) => {
        if (p.done) return;
        process.stdout.write(`\r${(p.got / 1048576).toFixed(1)} / ${(p.total / 1048576).toFixed(1)} MB  ${p.speed.toFixed(2)} MB/s   `);
      }
    });
    const size = fs.statSync(dest).size;
    console.log('');
    console.log(`完成：${r.parts} 连接，${r.seconds.toFixed(2)} s，${(r.bytes / 1048576 / r.seconds).toFixed(2)} MB/s`);
    console.log(`文件 ${dest} ${size} 字节`);
    console.log(`校验 ${size === r.bytes ? '通过（写入量一致）' : '失败'}`);
    fs.unlinkSync(dest);
  } catch (err) {
    console.error('失败', err.message);
    process.exit(1);
  }
})();
