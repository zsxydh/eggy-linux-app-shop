// 中央编译机：把几个源抓回来，统一成一张成品索引，打成 gz 交给客户端。
// 客户端不再做任何聚合，只下这张表。
// 用法: node index/pipeline.js [--out index/catalog_merged.json.gz]

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT = (() => {
  const i = process.argv.indexOf('--out');
  return i > -1 ? process.argv[i + 1] : path.join(ROOT, 'index', 'catalog_merged.json.gz');
})();
const TMP = path.join(ROOT, 'index', '.raw');
const SKIP = new Set((process.env.SKIP_SOURCES || '').split(',').map((s) => s.trim()).filter(Boolean));

fs.mkdirSync(TMP, { recursive: true });

function step(name, file, argv, env) {
  if (SKIP.has(name)) {
    console.log(`跳过 ${name}`);
    return null;
  }
  console.log(`=== 抓取 ${name} ===`);
  try {
    execFileSync(process.execPath, argv, {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, ...(env || {}) }
    });
  } catch (e) {
    // 单个源挂掉不能把整张索引拖没，用上一次的残留顶上
    console.warn(`✗ ${name} 抓取失败，沿用旧数据（如果有）`);
  }
  const p = path.join(TMP, file);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    return null;
  }
}

const norm = (s) => String(s || '').trim().toLowerCase();

// 四级匹配：AppStream ID → 包名 → 包名别名。命中就并成一张卡，保留所有安装方式。
function keysOf(item) {
  const keys = [];
  if (item.appstreamId) keys.push('asid:' + norm(item.appstreamId));
  if (item.pkg) keys.push('pkg:' + norm(item.pkg));
  for (const p of Array.isArray(item.pkgs) ? item.pkgs : []) {
    if (p) keys.push('pkg:' + norm(p));
  }
  for (const o of Array.isArray(item.offers) ? item.offers : []) {
    if (o && o.pkg) keys.push('pkg:' + norm(o.pkg));
  }
  return [...new Set(keys)];
}

function mergeOffers(base, extra) {
  const seen = new Set(base.map((o) => `${o.kind}|${o.pkg || ''}|${o.url || ''}`));
  for (const o of extra) {
    const k = `${o.kind}|${o.pkg || ''}|${o.url || ''}`;
    if (seen.has(k)) continue;
    seen.add(k);
    base.push(o);
  }
}

const index = new Map();
const merged = [];

function absorb(item) {
  const keys = keysOf(item).filter((k) => k !== 'pkg:');
  let hit = null;
  for (const k of keys) {
    if (index.has(k)) {
      hit = index.get(k);
      break;
    }
  }

  const offers = Array.isArray(item.offers) && item.offers.length
    ? item.offers.slice()
    : item.download_url
      ? [{ kind: 'deb', source: item.source, pkg: item.pkg, url: item.download_url, size: item.size || 0, arch: item.arch || 'amd64' }]
      : [];

  if (!hit) {
    const entry = {
      id: item.id,
      pkg: item.pkg,
      name: item.name || item.name_zh || item.pkg,
      name_zh: item.name_zh || item.name || '',
      summary: item.summary || '',
      version: item.version || '',
      arch: item.arch || 'amd64',
      size: item.size || 0,
      sha256: item.sha256 || null,
      source: item.source,
      cat: item.cat || 'others',
      category: item.category || '',
      file: item.file || '',
      download_url: item.download_url || '',
      icon: item.icon || '',
      website: item.website || '',
      author: item.author || '',
      updated: item.updated || '',
      downloads: item.downloads || 0,
      stars: item.stars || 0,
      appstreamId: item.appstreamId || '',
      sources: [item.source],
      offers,
      range: Boolean(item.range)
    };
    for (const k of keys) index.set(k, entry);
    merged.push(entry);
    return;
  }

  // 已存在：并安装方式，缺的字段补上，名字和分类不覆盖（先来的源优先，星火给的是中文名）
  mergeOffers(hit.offers, offers);
  if (!hit.sources.includes(item.source)) hit.sources.push(item.source);
  if (!hit.icon && item.icon) hit.icon = item.icon;
  if (!hit.summary && item.summary) hit.summary = item.summary;
  if (!hit.website && item.website) hit.website = item.website;
  if (!hit.version && item.version) hit.version = item.version;
  if (!hit.appstreamId && item.appstreamId) hit.appstreamId = item.appstreamId;
  if (!hit.download_url) hit.download_url = (offers.find((o) => o.kind === 'deb' && o.url) || {}).url || '';
  if (!hit.size) hit.size = item.size || 0;
  for (const k of keys) if (!index.has(k)) index.set(k, hit);
}

// 1. 星火（中文软件，优先当主卡）
const spark = step('spark', 'spark.json', ['index/fetch.js', '--out', path.join(TMP, 'spark.json'), '--merge', '__none__']);
// 2. GitHub（带 deb 的开源项目）
const github = step('github', 'github.json', ['index/fetch-github.js', '--out', path.join(TMP, 'github.json')], {
  GITHUB_TOKEN: process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
});
// 3. pkgcat（Debian 系，能直接 apt 装的）
const pkgcat = step('pkgcat', 'pkgcat.json', ['index/fetch-pkgcat.js', '--out', path.join(TMP, 'pkgcat.json')]);

for (const src of [spark, github, pkgcat]) {
  if (!src || !Array.isArray(src.apps)) continue;
  for (const a of src.apps) absorb(a);
  console.log(`已并入 ${src.apps.length} 条`);
}

// 排序：星火按下载量，其余按星数/名字垫后
merged.sort((a, b) => {
  const sa = a.source === 'spark' ? 0 : 1;
  const sb = b.source === 'spark' ? 0 : 1;
  if (sa !== sb) return sa - sb;
  if (sa === 0) return (b.downloads || 0) - (a.downloads || 0);
  return (b.stars || 0) - (a.stars || 0) || (b.downloads || 0) - (a.downloads || 0);
});

const categories = {
  chat: '聊天', network: '网络', reading: '阅读', office: '办公', video: '视频',
  games: '游戏', music: '音乐', image_graphics: '图形图像', development: '开发',
  themes: '主题', tools: '工具', github: 'GitHub 开源', others: '其他'
};

const payload = {
  generated_at: new Date().toISOString(),
  version: 2,
  sources: [...new Set(merged.flatMap((a) => a.sources))],
  total: merged.length,
  categories,
  apps: merged
};

const raw = Buffer.from(JSON.stringify(payload), 'utf8');
const gz = zlib.gzipSync(raw, { level: 9 });
fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
fs.writeFileSync(OUT, gz);

const aptCount = merged.filter((a) => a.offers.some((o) => o.kind === 'apt')).length;
const debCount = merged.filter((a) => a.offers.some((o) => o.kind === 'deb')).length;
console.log(
  `合并完成：${merged.length} 条（apt 可装 ${aptCount}，deb 直链 ${debCount}），` +
    `JSON ${(raw.length / 1048576).toFixed(1)} MB → gz ${(gz.length / 1048576).toFixed(2)} MB，写入 ${OUT}`
);
