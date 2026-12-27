// 从 GitHub 捞可以直接装的 Linux 软件：不猜「这是不是软件仓库」，
// 只认 release 资产里有没有 .deb —— 有就是能装的，没有就跳过。
// 用法: node index/fetch-github.js [--out index/github.json]
// 环境: GITHUB_TOKEN 用来抬高 API 配额；GH_MAX_REPOS 控制最多检查多少个仓库

const fs = require('node:fs');
const path = require('node:path');

const OUT = (() => {
  const i = process.argv.indexOf('--out');
  return i > -1 ? process.argv[i + 1] : 'index/github.json';
})();
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const UA = 'appdock-index/1.0 (+https://github.com/zsxydh/eggy-linux-app-shop)';
const MAX_REPOS = Math.max(20, Number(process.env.GH_MAX_REPOS) || 600);
const PER_QUERY = 100;

// 撒网用的查询：主题标签比关键词准，关键词只用来补漏。
// 这里只管「可能发 Linux 包的仓库」宽进，能不能装由 .deb 资产决定。
const QUERIES = [
  'topic:linux-app stars:>5 archived:false',
  'topic:linux-desktop stars:>5 archived:false',
  'topic:electron-app stars:>20 archived:false',
  'topic:deb stars:>1 archived:false',
  'topic:debian-package stars:>1 archived:false',
  'topic:apt stars:>1 archived:false',
  'topic:gtk stars:>40 archived:false',
  'topic:qt stars:>40 archived:false',
  'topic:tauri-app stars:>20 archived:false',
  'topic:appimage stars:>5 archived:false',
  '"linux desktop app" in:description stars:>30 archived:false',
  '"deb package" in:description stars:>10 archived:false',
  '"deb 安装包" in:description archived:false',
  '"提供 deb" in:description archived:false',
  'linux in:description stars:>100 deb in:readme archived:false'
];

// 调试符号、开发包、源码包都不是给人装的
const DEB_SKIP = /(-dbg|-dbgsym|-dev_|-dev\.deb|-symbols|\.ddeb$)/i;

const headers = {
  'user-agent': UA,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28'
};
if (TOKEN) headers.authorization = 'Bearer ' + TOKEN;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(url, tries = 3) {
  for (let i = 0; i < tries; i += 1) {
    let res;
    try {
      res = await fetch(url, { headers });
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(1500 * (i + 1));
      continue;
    }
    if (res.ok) return await res.json();
    // 没有 release 的仓库就是这个 404，正常跳过
    if (res.status === 404 || res.status === 451) return null;
    const throttled = res.status === 403 || res.status === 429;
    if (i === tries - 1) {
      console.warn('放弃', res.status, url);
      return null;
    }
    await sleep((throttled ? 6000 : 1200) * (i + 1));
  }
  return null;
}

// 一个 release 里挑一个最像给人用的 deb：只要 amd64 / 无架构限制的，
// 纯 arm 包在 x86 上装不了，收了只会误导
function pickDeb(assets) {
  if (!Array.isArray(assets)) return null;
  const debs = assets.filter((a) => a && /\.deb$/i.test(a.name || '') && !DEB_SKIP.test(a.name || ''));
  if (!debs.length) return null;
  const rank = (n) => {
    const s = n.toLowerCase();
    if (/amd64|x86_64|x64/.test(s)) return 0;
    if (/(^|[^a-z])all([^a-z]|$)|noarch|any\.deb/.test(s)) return 1;
    return 9;
  };
  const usable = debs.filter((a) => rank(a.name) < 9);
  if (!usable.length) return null;
  return usable.sort((a, b) => rank(a.name) - rank(b.name) || b.download_count - a.download_count)[0];
}

// arm/32 位包在 x86 桌面上装不了
const ARCH_SKIP = /(aarch64|arm64|armv7|armhf|armel|\barm\b|i386|i686|riscv|ppc|s390|source|src)/i;

function archRank(n) {
  const s = String(n || '').toLowerCase();
  if (/amd64|x86_64|x64|linux-64/.test(s)) return 0;
  if (/(^|[^a-z])all([^a-z]|$)|noarch|universal/.test(s)) return 1;
  return 9;
}

function bestBy(pool, extra) {
  return pool
    .filter((a) => archRank(a.name) < 9 && (!extra || extra(a)))
    .sort((a, b) => archRank(a.name) - archRank(b.name) || (b.download_count || 0) - (a.download_count || 0))[0] || null;
}

// 一个 release 只能挑一个安装方式：deb 优先（能跟着 apt 更新），
// 然后是 AppImage（单文件、免解压），最后是 tar.xz（解压到 ~/.local/opt）
function pickAsset(assets) {
  if (!Array.isArray(assets)) return null;
  const deb = pickDeb(assets);
  if (deb) return { kind: 'deb', asset: deb };

  const appImages = assets.filter((a) => a && /\.appimage$/i.test(a.name || '') && !ARCH_SKIP.test(a.name || ''));
  const ai = bestBy(appImages);
  if (ai) return { kind: 'appimage', asset: ai };

  const tars = assets.filter(
    (a) =>
      a &&
      /\.(tar\.xz|tar\.gz|tgz)$/i.test(a.name || '') &&
      !ARCH_SKIP.test(a.name || '') &&
      // 认 linux 字样，或者干脆是 x86_64/amd64 的包；mac/windows 的 tar 一律排除
      /linux|x86_64|amd64|universal/i.test(a.name || '') &&
      !/macos|darwin|win(dows)?|osx/i.test(a.name || '')
  );
  const tar = bestBy(tars);
  if (tar) return { kind: 'xz', asset: tar };

  return null;
}

// release 正文第一行经常是 "What's Changed" 这种废话，往下找真正的描述
const NOISE =
  /^(changelog|what'?s changed\??|full changelog.*|release date:?|new features?|features?|bug ?fixes?.*|fixes|changes|release|update|更新|更新内容|修复|变更|[a-z]{3}, \d{1,2} [a-z]{3} \d{4}.*)$/i;

function firstLine(text, max = 90) {
  const line = String(text || '')
    .split(/\r?\n/)
    .map((x) => x.replace(/^[\s#>*\-•]+/, '').replace(/[`*_]/g, '').trim())
    .find((x) => x && x.length > 3 && !NOISE.test(x) && !/^https?:/i.test(x));
  return (line || '').slice(0, max);
}

function normArch(name) {
  const s = String(name).toLowerCase();
  if (/arm64|aarch64/.test(s)) return 'arm64';
  return 'amd64';
}

(async () => {
  if (!TOKEN) console.warn('没给 GITHUB_TOKEN，配额只有 60 次/小时，抓不了几个');

  // 0. 人工提交的仓库（Issue app-submission 流程写进 extra-repos.txt），优先抓，不受撒网限额约束
  const extras = [];
  try {
    const f = path.resolve('index/extra-repos.txt');
    for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = line.trim().match(/^(?:https?:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
      if (m) extras.push({ full: `${m[1]}/${m[2]}`, owner: m[1], name: m[2] });
    }
  } catch (_) {
    /* 没有这个文件就是没提交过 */
  }

  // 1. 多路搜索，按仓库去重
  const repos = new Map();
  for (const e of extras) {
    repos.set(e.full, {
      full_name: e.full,
      name: e.name,
      owner: { login: e.owner, avatar_url: `https://github.com/${e.owner}.png?size=96` },
      html_url: `https://github.com/${e.full}`,
      stargazers_count: 0
    });
  }
  if (extras.length) console.log(`人工提交仓库 ${extras.length} 个，优先抓取`);
  for (const q of QUERIES) {
    if (repos.size >= MAX_REPOS) break;
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${PER_QUERY}`;
    const data = await api(url, 2);
    const items = (data && data.items) || [];
    for (const r of items) {
      if (!r || r.archived || r.disabled || r.fork || r.is_template) continue;
      if (repos.has(r.full_name)) continue;
      repos.set(r.full_name, r);
    }
    console.log(`搜索「${q}」→ 命中 ${items.length}，累计候选 ${repos.size}`);
    await sleep(2500); // Search API 30 次/分钟，留点余量
  }

  // 2. 逐个看最新 release 里有没有能装的包（deb / AppImage / tar.xz）
  const apps = [];
  let checked = 0;
  const budget = MAX_REPOS + extras.length;
  const kinds = { deb: 0, appimage: 0, xz: 0 };
  for (const [full, r] of repos) {
    if (checked >= budget) break;
    checked += 1;
    const rel = await api(`https://api.github.com/repos/${full}/releases/latest`, 2);
    if (checked % 25 === 0) await sleep(200); // 别把二级限流撞出来
    if (!rel || rel.draft) continue;
    const pick = pickAsset(rel.assets);
    if (!pick || !pick.asset) continue;
    const asset = pick.asset;
    kinds[pick.kind] = (kinds[pick.kind] || 0) + 1;

    const owner = (r.owner && r.owner.login) || full.split('/')[0];
    apps.push({
      id: 'gh:' + full.toLowerCase(),
      pkg: r.name,
      name: r.name,
      name_zh: r.name,
      summary: firstLine(rel.body) || firstLine(r.description),
      version: String(rel.tag_name || '').replace(/^v/i, ''),
      arch: normArch(asset.name),
      size: Number(asset.size) || 0,
      sha256: null,
      source: 'github',
      cat: 'github',
      category: 'GitHub 开源',
      file: asset.name,
      download_url: asset.browser_download_url,
      offers: [
        {
          kind: pick.kind,
          source: 'github',
          pkg: r.name,
          url: asset.browser_download_url,
          size: Number(asset.size) || 0,
          arch: normArch(asset.name),
          file: asset.name
        }
      ],
      icon: (r.owner && r.owner.avatar_url) || '',
      website: r.html_url,
      author: owner,
      updated: rel.published_at || '',
      downloads: Number(asset.download_count) || 0,
      stars: Number(r.stargazers_count) || 0,
      range: true
    });
    if (apps.length % 20 === 0) console.log(`已收录 ${apps.length}（检查到第 ${checked} 个仓库）`);
  }

  // 星多的靠前
  apps.sort((a, b) => b.stars - a.stars || b.downloads - a.downloads);

  const payload = {
    generated_at: new Date().toISOString(),
    sources: ['github'],
    total: apps.length,
    apps
  };
  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload), 'utf8');
  console.log(
    `检查 ${checked} 个仓库，收录 ${apps.length} 个（deb ${kinds.deb || 0} / AppImage ${kinds.appimage || 0} / tar.xz ${kinds.xz || 0}），写入 ${OUT} ` +
      (fs.statSync(OUT).size / 1024).toFixed(1) + ' KB'
  );
})().catch((e) => {
  console.error('失败:', e);
  process.exit(1);
});
