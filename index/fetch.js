// 拉取星火商店全库，归一化成单一索引 apps.json
// 用法: node index/fetch.mjs [--out index/apps.json]

const BASE = process.env.SPARK_BASE || 'https://d.spark-app.store';
const ARCH = process.env.SPARK_ARCH || 'store';
const OUT = (() => {
  const i = process.argv.indexOf('--out');
  return i > -1 ? process.argv[i + 1] : 'index/apps.json';
})();

const fs = require('node:fs');
const path = require('node:path');

// 合并 GitHub 那条线的结果（由 fetch-github.js 产出），没有就只出星火
const MERGE = (() => {
  const i = process.argv.indexOf('--merge');
  if (i > -1) return process.argv[i + 1];
  const guess = path.join(path.dirname(path.resolve(OUT)), 'github.json');
  return fs.existsSync(guess) ? guess : '';
})();

const UA = 'appdock-index/1.0 (+https://github.com/zsxydh/eggy-linux-app-shop)';

async function getJson(url, retry = 2) {
  for (let i = 0; i <= retry; i += 1) {
    try {
      const res = await fetch(url, { headers: { 'user-agent': UA } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      if (i === retry) throw e;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
}

// "206.56 KB" / "1.2 MB" → 字节
function parseSize(s) {
  if (!s) return 0;
  const m = String(s).match(/([\d.]+)\s*(B|KB|MB|GB)/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  const mul = unit === 'GB' ? 1073741824 : unit === 'MB' ? 1048576 : unit === 'KB' ? 1024 : 1;
  return Math.round(n * mul);
}

// More 里第一段有意义的文字作简介
function summarize(more) {
  if (!more) return '';
  const first = String(more)
    .split('\n')
    .map((x) => x.replace(/^[\s\-*•]+/, '').replace(/-------------------------------------/g, '').trim())
    .find((x) => x && x.length > 1 && !/^[\d.、]+\s*$/.test(x));
  return (first || '').slice(0, 90);
}

function normalize(catKey, catZh, raw) {
  if (!raw || !raw.Pkgname || !raw.Filename) return null;
  const dl = `${BASE}/${ARCH}/${catKey}/${raw.Pkgname}/${raw.Filename}`;
  const icon = raw.icons || `${BASE}/${ARCH}/${catKey}/${raw.Pkgname}/icon.png`;
  return {
    id: 'spark:' + raw.Pkgname,
    pkg: raw.Pkgname,
    name: raw.Name || raw.Pkgname,
    name_zh: raw.Name || raw.Pkgname,
    summary: summarize(raw.More),
    version: raw.Version || '',
    arch: /arm|aarch/i.test(raw.Filename) ? 'arm64' : 'amd64',
    size: parseSize(raw.Size),
    sha256: null,
    source: 'spark',
    cat: catKey,
    category: catZh,
    file: raw.Filename,
    download_url: dl,
    icon,
    website: raw.Website || '',
    author: raw.Author || '',
    updated: raw.Update || '',
    downloads: Number(raw.DownloadTimes) || 0,
    range: true
  };
}

(async () => {
  const cats = await getJson(`${BASE}/${ARCH}/categories.json`);
  const keys = Object.keys(cats);
  console.log('分类数:', keys.length);

  const apps = [];
  const seen = new Set();
  const stat = {};

  for (const key of keys) {
    const zh = (cats[key] && cats[key].zh) || key;
    let list = [];
    try {
      list = await getJson(`${BASE}/${ARCH}/${key}/applist.json`);
    } catch (e) {
      console.warn('跳过分类', key, String(e.message));
      stat[key] = 0;
      continue;
    }
    let kept = 0;
    for (const raw of Array.isArray(list) ? list : []) {
      const item = normalize(key, zh, raw);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      apps.push(item);
      kept += 1;
    }
    stat[key] = kept;
    console.log(`${key}(${zh}) ${kept}`);
  }

  // 下载量高的排前面，前端默认顺序也好用
  apps.sort((a, b) => b.downloads - a.downloads);

  const sources = ['spark'];
  const categories = Object.fromEntries(keys.map((k) => [k, (cats[k] && cats[k].zh) || k]));

  // GitHub 那批接在后面：它们已经按星数排好，星火仍按下载量排
  if (MERGE && fs.existsSync(MERGE)) {
    try {
      const gh = JSON.parse(fs.readFileSync(MERGE, 'utf8'));
      let merged = 0;
      for (const item of Array.isArray(gh.apps) ? gh.apps : []) {
        if (!item || !item.id || seen.has(item.id)) continue;
        seen.add(item.id);
        apps.push(item);
        merged += 1;
      }
      if (merged) {
        sources.push('github');
        categories.github = 'GitHub 开源';
        console.log('合并 GitHub 条目', merged);
      }
    } catch (e) {
      console.warn('合并 GitHub 索引失败，忽略:', String(e.message));
    }
  }

  const payload = {
    generated_at: new Date().toISOString(),
    sources,
    total: apps.length,
    categories,
    apps
  };

  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload), 'utf8');
  console.log('写入', OUT, (fs.statSync(OUT).size / 1024).toFixed(1) + ' KB', '共', apps.length, '条');
})().catch((e) => {
  console.error('失败:', e);
  process.exit(1);
});
