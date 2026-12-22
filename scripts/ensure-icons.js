#!/usr/bin/env node
'use strict';

/**
 * 预热：把内置目录（src/data/apps.json）里所有 flatpak 包名的图标拉到本地缓存
 * 应用启动时也会自动做一次，这个脚本用于开发调试或手动补齐
 *
 *   node scripts/ensure-icons.js
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Catalog } = require('../src/main/catalog');

const root = path.join(__dirname, '..');
const dataFile = path.join(root, 'src', 'data', 'apps.json');

function cacheDir() {
  if (process.env.APPDATA) return path.join(process.env.APPDATA, 'AppDock', 'flathub');
  return path.join(os.homedir(), '.config', 'AppDock', 'flathub');
}

const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
const ids = (data.apps || []).map((a) => a.install && a.install.flatpak).filter(Boolean);

console.log(`内置 flatpak 包名 ${ids.length} 个`);
console.log(`缓存目录 ${cacheDir()}`);

const catalog = new Catalog(cacheDir()).load();
console.log(`缓存里已有 ${catalog.status().synced} 条`);

let last = 0;
catalog
  .syncIds(ids, {
    onProgress(p) {
      if (p.phase !== 'apps') return;
      if (p.done - last >= 5 || p.done === p.total) {
        last = p.done;
        process.stdout.write(`\r${p.done}/${p.total} ${(p.current || '').padEnd(40)}`);
      }
    }
  })
  .then((r) => {
    console.log('');
    console.log(`完成：更新 ${r.done}，失败 ${r.failed}，缓存共 ${catalog.status().synced} 条`);
  })
  .catch((err) => {
    console.error('失败', err);
    process.exit(1);
  });
