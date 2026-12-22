'use strict';

/**
 * Flathub 目录同步
 * - 拉全量应用 id 列表（一次 93 KB）
 * - 与本地缓存比对，只补新增的、超过 7 天的
 * - 图标缓存到本地 icons/*.png，命中就不再重复下载
 */

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

const API_LIST = '/api/v2/appstream';
const API_APP = '/api/v2/appstream/';
const ICON_PATH = '/media/icons/128x128';

const STALE_MS = 7 * 24 * 60 * 60 * 1000;

/* Flathub 分类 → 本地分类 */
const CAT_MAP = {
  AudioVideo: 'media',
  Audio: 'media',
  Video: 'media',
  Development: 'dev',
  Graphics: 'design',
  Network: 'network',
  Office: 'office',
  System: 'system',
  Utility: 'system',
  Game: 'game',
  Education: 'office',
  Science: 'dev',
  Graphics2: 'design'
};

let _net = null;
try {
  _net = require('electron').net;
} catch (e) {}
const doFetch = _net ? _net.fetch.bind(_net) : globalThis.fetch;

async function withTimeout(url, opts, timeout, want) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await doFetch(url, { ...opts, signal: ctl.signal, redirect: 'follow' });
    if (res.status !== 200) {
      try {
        await res.arrayBuffer();
      } catch (e) {}
      throw new Error(`HTTP ${res.status}`);
    }
    return want === 'buffer' ? Buffer.from(await res.arrayBuffer()) : await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function getJson(url, timeout = 20000) {
  return withTimeout(url, { headers: { 'User-Agent': 'AppDock/0.2', accept: 'application/json' } }, timeout, 'json');
}

function getBuffer(url, timeout = 20000) {
  return withTimeout(url, { headers: { 'User-Agent': 'AppDock/0.2' } }, timeout, 'buffer');
}

class Catalog {
  constructor(dir, opts = {}) {
    this.dir = dir;
    this.iconDir = path.join(dir, 'icons');
    this.indexFile = path.join(dir, 'index.json');
    // Flathub API 与图标 CDN，可指到自建的 Cloudflare Worker 反代
    this.apiBase = String(opts.apiBase || 'https://flathub.org').replace(/\/+$/, '');
    this.iconBase = String(opts.iconBase || opts.apiBase || 'https://dl.flathub.org').replace(/\/+$/, '');
    this.data = { updatedAt: 0, total: 0, apps: {} };
    this.running = false;
    this.abort = false;
  }

  setBases(apiBase, iconBase) {
    this.apiBase = String(apiBase || 'https://flathub.org').replace(/\/+$/, '');
    this.iconBase = String(iconBase || apiBase || 'https://dl.flathub.org').replace(/\/+$/, '');
  }

  load() {
    fs.mkdirSync(this.iconDir, { recursive: true });
    try {
      this.data = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      if (!this.data.apps) this.data = { updatedAt: 0, total: 0, apps: {} };
    } catch (_) {
      this.data = { updatedAt: 0, total: 0, apps: {} };
    }
    return this;
  }

  save() {
    this.data.total = Object.keys(this.data.apps).length;
    this.data.updatedAt = Date.now();
    fs.writeFileSync(this.indexFile, JSON.stringify(this.data));
  }

  status() {
    return {
      total: this.data.total || 0,
      synced: Object.keys(this.data.apps).length,
      updatedAt: this.data.updatedAt || 0,
      running: this.running,
      iconDir: this.iconDir
    };
  }

  list() {
    const out = [];
    for (const id of Object.keys(this.data.apps)) {
      const a = this.data.apps[id];
      out.push({
        id: a.id,
        name: a.name,
        cn: a.developer || '',
        desc: a.summary,
        long: a.summary,
        cats: a.cats,
        tags: a.tags || [],
        install: { flatpak: a.id },
        homepage: a.url || `https://flathub.org/apps/${a.id}`,
        license: a.license || '—',
        icon: a.icon ? `appdock-icon://icon/${a.id}.png?v=${a.at}` : null,
        source: 'flathub',
        developer: a.developer || ''
      });
    }
    out.sort((x, y) => x.name.localeCompare(y.name));
    return out;
  }

  async fetchIdList() {
    const ids = await getJson(this.apiBase + API_LIST);
    if (!Array.isArray(ids)) throw new Error('列表格式异常');
    return ids;
  }

  mapCategories(raw) {
    const cats = [];
    for (const c of raw || []) {
      const mapped = CAT_MAP[c];
      if (mapped && !cats.includes(mapped)) cats.push(mapped);
    }
    if (!cats.length) cats.push('system');
    return cats;
  }

  async syncOne(id) {
    const detail = await getJson(this.apiBase + API_APP + encodeURIComponent(id));
    const entry = {
      id,
      name: detail.name || id,
      summary: detail.summary || '',
      developer: detail.developer_name || '',
      cats: this.mapCategories(detail.categories),
      tags: (detail.categories || []).slice(0, 2),
      license: detail.project_license || '',
      url: (detail.urls && (detail.urls.homepage || detail.urls.vcs_browser)) || `https://flathub.org/apps/${id}`,
      icon: Boolean(detail.icon),
      at: Date.now()
    };

    if (entry.icon) {
      const file = path.join(this.iconDir, `${id}.png`);
      if (!fs.existsSync(file)) {
        try {
          const buf = await getBuffer(`${this.iconBase}${ICON_PATH}/${encodeURIComponent(id)}.png`);
          fs.writeFileSync(file, buf);
        } catch (_) {
          entry.icon = false;
        }
      }
    }

    this.data.apps[id] = entry;
    return entry;
  }

  /**
   * @param {{force?:boolean, limit?:number, onProgress?:(p:object)=>void}} opts
   */
  async sync(opts = {}) {
    if (this.running) return { ok: false, error: '同步进行中' };
    this.running = true;
    this.abort = false;

    const emit = (payload) => {
      if (opts.onProgress) opts.onProgress(payload);
    };

    try {
      emit({ phase: 'list', done: 0, total: 0, message: '拉取应用列表' });
      const ids = await this.fetchIdList();

      const now = Date.now();
      let todo = ids.filter((id) => {
        const e = this.data.apps[id];
        if (!e) return true;
        if (opts.force) return true;
        return now - (e.at || 0) > STALE_MS;
      });

      if (typeof opts.limit === 'number' && opts.limit > 0) todo = todo.slice(0, opts.limit);

      const total = todo.length;
      emit({ phase: 'apps', done: 0, total, message: `需要更新 ${total} 个，共 ${ids.length} 个` });

      let done = 0;
      let failed = 0;
      const concurrency = 10;
      let cursor = 0;

      const worker = async () => {
        while (cursor < todo.length && !this.abort) {
          const id = todo[cursor];
          cursor += 1;
          try {
            const entry = await this.syncOne(id);
            done += 1;
            emit({ phase: 'apps', done, total, current: entry.name, id });
          } catch (_) {
            failed += 1;
            done += 1;
            emit({ phase: 'apps', done, total, current: id, id, failed: true });
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, worker));

      this.save();
      this.running = false;
      emit({ phase: 'done', done, total, failed, message: `同步完成，失败 ${failed} 个` });
      return { ok: true, done, failed, total: ids.length };
    } catch (err) {
      this.running = false;
      const message = String(err && err.message);
      emit({ phase: 'error', message });
      return { ok: false, error: message };
    }
  }

  /**
   * 只补指定 id（内置目录里的条目），缺图标或缺记录才拉，用于让内置应用也有真图标
   * @param {string[]} ids
   * @param {{onProgress?:(p:object)=>void}} opts
   */
  async syncIds(ids, opts = {}) {
    if (this.running) return { ok: false, error: 'busy' };
    const todo = (ids || []).filter((id) => {
      if (!id) return false;
      const e = this.data.apps[id];
      return !e || !e.icon;
    });
    if (!todo.length) return { ok: true, done: 0, failed: 0, total: 0 };

    this.running = true;
    this.abort = false;
    const emit = (payload) => {
      if (opts.onProgress) opts.onProgress(payload);
    };

    let done = 0;
    let failed = 0;
    let cursor = 0;
    emit({ phase: 'apps', done: 0, total: todo.length, message: `补内置图标 ${todo.length} 个` });

    const worker = async () => {
      while (cursor < todo.length && !this.abort) {
        const id = todo[cursor];
        cursor += 1;
        try {
          await this.syncOne(id);
        } catch (_) {
          failed += 1;
        }
        done += 1;
        emit({ phase: 'apps', done, total: todo.length, current: id, id });
      }
    };

    try {
      await Promise.all(Array.from({ length: 6 }, worker));
      this.save();
    } finally {
      this.running = false;
    }
    emit({ phase: 'done', done, total: todo.length, failed, silent: true, message: '内置图标补齐' });
    return { ok: true, done, failed, total: todo.length };
  }

  cancel() {
    if (!this.running) return false;
    this.abort = true;
    return true;
  }
}

module.exports = { Catalog };
