'use strict';

/**
 * 聚合索引的本地仓库
 *
 * 策略（按需求）：
 *   1. 每次启动都尝试拉一次远端索引（多源回退，谁通用谁）
 *   2. 拉成功就落盘，之后一切读取都走本地缓存
 *   3. 拉失败就继续用上一次的缓存；连缓存都没有才用打包内置的兜底
 *   4. 搜索 / 分类 / 过滤全部发生在前端，这里不做任何查询
 */

const fs = require('node:fs');
const zlib = require('node:zlib');
const path = require('node:path');

/**
 * 多源回退。重活全在 GitHub Actions 里做完了，客户端只下这张成品索引：
 * 优先 Release 上的 catalog_merged.json.gz，国内慢就走 gh 代理，
 * 最后才是仓库里那份不分源的 apps.json。
 */
const SOURCES = [
  'https://github.com/zsxydh/eggy-linux-app-shop/releases/download/index/catalog_merged.json.gz',
  'https://gh-proxy.com/https://github.com/zsxydh/eggy-linux-app-shop/releases/download/index/catalog_merged.json.gz',
  'https://cdn.jsdelivr.net/gh/zsxydh/eggy-linux-app-shop@main/index/apps.json',
  'https://eggy.jky.ccwu.cc'
];

const UA = 'AppDock/1.0 (+linux app store)';

// 星火分类 → 侧栏板块
const CAT_MAP = {
  chat: 'network',
  network: 'network',
  reading: 'office',
  office: 'office',
  video: 'media',
  games: 'game',
  music: 'media',
  image_graphics: 'design',
  development: 'dev',
  themes: 'design',
  tools: 'essential',
  github: 'essential',
  others: 'system'
};

let nodeFetchTimeout = null;

async function fetchJson(url, timeout = 20000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': UA, accept: 'application/json, */*' },
      redirect: 'follow',
      signal: ctl.signal
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    // gzip 看魔数就行，不依赖 URL 后缀和 content-encoding
    const text =
      buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b
        ? zlib.gunzipSync(buf).toString('utf8')
        : buf.toString('utf8');
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.apps) || !data.apps.length) throw new Error('empty index');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

class IndexStore {
  constructor(dir, opts = {}) {
    this.dir = dir;
    this.iconDir = path.join(dir, 'icons');
    this.cacheFile = path.join(dir, 'apps.json');
    this.fallbackFile = opts.fallback || null;
    this.data = { generated_at: null, total: 0, apps: [] };
    this.source = 'none';
    this.running = false;
  }

  load() {
    fs.mkdirSync(this.iconDir, { recursive: true });
    const tryFile = (file, tag) => {
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (raw && Array.isArray(raw.apps) && raw.apps.length) {
          this.data = raw;
          this.source = tag;
          return true;
        }
      } catch (_) {}
      return false;
    };
    if (!tryFile(this.cacheFile, 'cache') && this.fallbackFile) tryFile(this.fallbackFile, 'bundled');
    return this;
  }

  save() {
    try {
      fs.writeFileSync(this.cacheFile, JSON.stringify(this.data), 'utf8');
    } catch (_) {}
  }

  status() {
    return {
      total: this.data.total || this.data.apps.length,
      synced: this.data.apps.length,
      updatedAt: this.data.generated_at ? Date.parse(this.data.generated_at) || 0 : 0,
      running: this.running,
      source: this.source
    };
  }

  /** 转成前端一直用的结构，字段名不动，前端渲染逻辑零改动 */
  list() {
    const out = [];
    for (const a of this.data.apps || []) {
      if (!a) continue;
      const offers = Array.isArray(a.offers) ? a.offers : [];
      // 有系统包名的优先走 apt，装完能跟着系统更新；没有再退 deb 直链，
      // 再不行就是单文件 AppImage 或 tar.xz（这两条要自己落地、自己建启动器）
      const apt = offers.find((o) => o && o.kind === 'apt' && o.pkg);
      const deb = offers.find((o) => o && o.kind === 'deb' && o.url);
      const ai = offers.find((o) => o && o.kind === 'appimage' && o.url);
      const xz = offers.find((o) => o && o.kind === 'xz' && o.url);
      const pkg = (apt && apt.pkg) || (deb && deb.pkg) || (ai && ai.pkg) || (xz && xz.pkg) || a.pkg || '';
      if (!pkg) continue;
      const downloadUrl = (deb && deb.url) || a.download_url || '';
      if (!apt && !downloadUrl && !ai && !xz) continue;

      let install;
      if (apt) install = { apt: apt.pkg };
      else if (downloadUrl) install = { deb: pkg, url: downloadUrl };
      else if (ai) install = { appimage: ai.url };
      else install = { xz: xz.url, xzPkg: pkg };

      const cat = CAT_MAP[a.cat] || 'system';
      out.push({
        id: a.id || 'app:' + pkg,
        name: a.name || a.name_zh || pkg,
        cn: a.author || '',
        desc: a.summary || '',
        long: a.summary || '',
        cats: [cat],
        tags: [],
        install,
        homepage: a.website || '',
        license: '—',
        icon: a.icon ? `appdock-icon://icon/${pkg}.png` : null,
        source: a.source || 'spark',
        developer: a.author || '',
        size: (deb && deb.size) || (ai && ai.size) || (xz && xz.size) || a.size || 0,
        version: a.version || ''
      });
    }
    return out;
  }

  iconUrl(pkg) {
    for (const a of this.data.apps || []) {
      if (a.pkg === pkg) return a.icon || null;
      if (Array.isArray(a.offers)) {
        const o = a.offers.find((x) => x && x.pkg === pkg);
        if (o) return a.icon || null;
      }
    }
    return null;
  }

  /** 拉一次远端索引；失败保留旧数据 */
  async refresh() {
    if (this.running) return { ok: false, error: 'busy' };
    this.running = true;
    try {
      for (const base of SOURCES) {
        try {
          const data = await fetchJson(base);
          this.data = data;
          this.source = base;
          this.save();
          return { ok: true, total: data.apps.length, source: base, generated_at: data.generated_at };
        } catch (_) {
          /* 换下一个源 */
        }
      }
      return { ok: false, error: '所有源都不可用' };
    } finally {
      this.running = false;
    }
  }
}

module.exports = { IndexStore };
