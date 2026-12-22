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
const path = require('node:path');

// 多源回退：Worker 自定义域名 → jsDelivr → gh 代理
const SOURCES = [
  'https://eggy.jky.ccwu.cc',
  'https://eggy.codeblock.cc.cd',
  'https://cdn.jsdelivr.net/gh/zsxydh/eggy-linux-app-shop@main/index/apps.json',
  'https://gh-proxy.com/https://raw.githubusercontent.com/zsxydh/eggy-linux-app-shop/main/index/apps.json'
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
  others: 'system'
};

let nodeFetchTimeout = null;

async function fetchJson(url, timeout = 12000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': UA, accept: 'application/json' },
      redirect: 'follow',
      signal: ctl.signal
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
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
      if (!a || !a.pkg) continue;
      const cat = CAT_MAP[a.cat] || 'system';
      out.push({
        id: a.id,
        name: a.name,
        cn: a.author || '',
        desc: a.summary || '',
        long: a.summary || '',
        cats: [cat],
        tags: [],
        install: { deb: a.pkg, url: a.download_url },
        homepage: a.website || '',
        license: '—',
        icon: a.icon ? `appdock-icon://icon/${a.pkg}.png` : null,
        source: 'spark',
        developer: a.author || '',
        size: a.size || 0,
        version: a.version || ''
      });
    }
    return out;
  }

  iconUrl(pkg) {
    for (const a of this.data.apps || []) {
      if (a.pkg === pkg) return a.icon || null;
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
