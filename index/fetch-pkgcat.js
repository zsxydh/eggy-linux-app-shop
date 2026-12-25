// 抓 pkgcat.org 的 Debian 系桌面应用：拿到真实包名 + deb 直链。
// 客户端优先直接 apt install <包名>，装不上再拿直链兜底。
// 用法: node index/fetch-pkgcat.js [--out index/pkgcat.json]
// 环境: PKGCAT_MAX_APPS 最多处理多少个应用（默认 2600）；PKGCAT_DISTRO 指定发行版 id

const fs = require('node:fs');
const path = require('node:path');

const API = process.env.PKGCAT_API || 'https://pkgcat.org/api';
const OUT = (() => {
  const i = process.argv.indexOf('--out');
  return i > -1 ? process.argv[i + 1] : 'index/pkgcat.json';
})();
const PER_PAGE = 50;
const MAX_APPS = Math.max(50, Number(process.env.PKGCAT_MAX_APPS) || 2600);
const CONCURRENCY = Math.max(1, Number(process.env.PKGCAT_CONCURRENCY) || 8);
const UA = 'appdock-index/1.0 (+https://github.com/zsxydh/eggy-linux-app-shop)';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, tries = 2) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': UA, accept: 'application/json' },
        signal: AbortSignal.timeout(20000)
      });
      if (res.ok) return await res.json();
      if (res.status === 404) return null;
      if (i === tries - 1) return null;
    } catch (_) {
      if (i === tries - 1) return null;
    }
    await sleep(500 * (i + 1));
  }
  return null;
}

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      try {
        out[i] = await fn(items[i], i);
      } catch (_) {
        out[i] = null;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

const pick = (v) => {
  if (!v) return '';
  if (typeof v === 'string') return v;
  return v.zh || v['zh-CN'] || v.en || Object.values(v)[0] || '';
};

// categories 基本是空的，按名字和简介猜一个板块，总比全塞「其他」强
function guessCat(app) {
  const t = [pick(app.name), pick(app.summary), app.appstreamId || ''].join(' ').toLowerCase();
  if (/game|游戏|棋|扑克|emulator|模拟器/.test(t)) return 'games';
  if (/music|audio|音乐|player|video|视频|影音|subtitle/.test(t)) return 'video';
  if (/image|photo|graphic|绘图|图像|设计|screenshot|painter/.test(t)) return 'image_graphics';
  if (/editor|ide|develop|git|code|编译|开发|debug/.test(t)) return 'development';
  if (/chat|mail|browser|ftp|torrent|download|网络|terminal|ssh/.test(t)) return 'network';
  if (/office|write|sheet|文档|笔记|pdf|calendar/.test(t)) return 'office';
  if (/theme|icon|font|壁纸|wallpaper/.test(t)) return 'themes';
  if (/system|monitor|文件|设置|disk|backup/.test(t)) return 'tools';
  return 'others';
}

(async () => {
  // 1. 找到 Debian 的发行版 id（取应用最多的那个版本）
  let distroId = Number(process.env.PKGCAT_DISTRO) || 0;
  if (!distroId) {
    const distros = await getJson(`${API}/distros?perPage=0`);
    const debian = ((distros && distros.data) || [])
      .filter((d) => d && /^debian$/i.test(d.name || '') && (d.pkgType || 'deb') === 'deb')
      .sort((a, b) => (b.appCount || 0) - (a.appCount || 0));
    if (!debian.length) throw new Error('没找到 Debian 发行版');
    distroId = debian[0].id;
    console.log(`Debian distroId=${distroId}，应用数 ${debian[0].appCount}`);
  }

  // 2. 分页拉应用清单
  const list = [];
  let page = 1;
  let lastPage = 1;
  for (; page <= 120; page += 1) {
    const body = await getJson(`${API}/apps?distroId=${distroId}&page=${page}&perPage=${PER_PAGE}&locale=zh-CN`);
    const rows = (body && body.data) || [];
    if (!rows.length) break;
    lastPage = (body.metadata && body.metadata.lastPage) || page;
    for (const a of rows) {
      if (!a || a.deprecated) continue;
      list.push(a);
      if (list.length >= MAX_APPS) break;
    }
    if (list.length >= MAX_APPS || page >= lastPage) break;
    if (page % 10 === 0) console.log(`清单第 ${page}/${lastPage} 页，累计 ${list.length}`);
    await sleep(150);
  }
  console.log(`应用清单 ${list.length} 条，开始查包名`);

  // 3. 逐个查 deb 包：拿包名 + amd64 直链
  let done = 0;
  const apps = await pool(list, CONCURRENCY, async (app) => {
    const body = await getJson(`${API}/apps/${app.id}/pkgs?type=deb&perPage=50`);
    done += 1;
    if (done % 200 === 0) console.log(`已查 ${done}/${list.length}`);
    const pkgs = (body && body.data) || [];
    if (!pkgs.length) return null;

    // x86_64 / amd64 优先，纯 arm 的跳过
    const usable = pkgs.filter((p) => /amd64|x86_64|i386|noarch|all/i.test(String(p.arch || '') + ' ' + String(p.name || '')));
    if (!usable.length) return null;
    const best = usable.find((p) => /amd64|x86_64/i.test(String(p.arch || ''))) || usable[0];

    const pkgNames = [...new Set(usable.map((p) => p.name).filter(Boolean))];
    const pkg = best.name;
    if (!pkg) return null;

    const iconPath = app.icon && app.icon.url ? app.icon.url : '';
    return {
      id: 'pkgcat:' + (app.appstreamId || app.id),
      pkg,
      name: pick(app.name) || pkg,
      name_zh: pick(app.name) || pkg,
      summary: pick(app.summary).slice(0, 120),
      version: best.version || app.version || '',
      arch: 'amd64',
      size: Number(best.size) || 0,
      sha256: best.checksum || null,
      source: 'pkgcat',
      cat: guessCat(app),
      category: '',
      file: '',
      download_url: best.downloadUrl || '',
      icon: iconPath ? 'https://pkgcat.org' + iconPath : '',
      website: app.homepage || '',
      author: pick(app.name) || '',
      updated: app.releasedAt || '',
      downloads: 0,
      appstreamId: app.appstreamId || '',
      pkgs: pkgNames.slice(0, 6),
      offers: [
        { kind: 'apt', source: 'pkgcat', pkg, distro: 'debian' },
        ...(best.downloadUrl
          ? [{ kind: 'deb', source: 'pkgcat', pkg, url: best.downloadUrl, size: Number(best.size) || 0, arch: 'amd64' }]
          : [])
      ],
      range: false
    };
  });

  const kept = apps.filter(Boolean);
  kept.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));

  const payload = {
    generated_at: new Date().toISOString(),
    sources: ['pkgcat'],
    distroId,
    total: kept.length,
    apps: kept
  };
  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload), 'utf8');
  console.log(`收录 ${kept.length} 个可直接 apt 装的 Debian 应用，写入 ${OUT}`);
})().catch((e) => {
  console.error('失败:', e);
  process.exit(1);
});
