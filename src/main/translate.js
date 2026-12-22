'use strict';

/**
 * 英文描述 -> 中文。按需翻译 + 本地缓存，不预翻全库。
 *
 * 通道优先级：
 *   1. 设置里填了 DeepL key：走 api-free.deepl.com（免费额度 50 万字符/月，够翻全库）
 *   2. 没有 key：走 MyMemory（匿名约 5000 字符/天，够浏览时随手翻几十个应用）
 *
 * 结果按原文 hash 落盘缓存，同一段永远只翻一次。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

let _net = null;
try {
  _net = require('electron').net;
} catch (e) {}
const doFetch = _net ? _net.fetch.bind(_net) : globalThis.fetch;

let cacheFile = null;
let cache = null;

function init(dir) {
  cacheFile = path.join(dir, 'translate.json');
  try {
    cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  } catch (e) {
    cache = {};
  }
  return cache;
}

function persist() {
  if (!cacheFile) return;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(cache));
  } catch (e) {}
}

function cacheGet(text) {
  if (!cache) return null;
  return cache[key(text, 'local')] || null;
}

let saveTimer = null;
function cacheSet(text, zh) {
  if (!cache || !zh) return;
  cache[key(text, 'local')] = zh;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persist();
  }, 1200);
}

function key(text, engine) {
  return engine + ':' + crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

/** 按句子切块，尽量不超过 limit 个字符，避免把一句话劈开 */
function chunk(text, limit) {
  const out = [];
  const parts = text.split(/(?<=[.!?。！？])\s+/);
  let buf = '';
  for (const p of parts) {
    if (!p) continue;
    if ((buf + ' ' + p).trim().length <= limit) {
      buf = (buf ? buf + ' ' : '') + p;
      continue;
    }
    if (buf) out.push(buf.trim());
    if (p.length <= limit) {
      buf = p;
    } else {
      for (let i = 0; i < p.length; i += limit) out.push(p.slice(i, i + limit));
      buf = '';
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

async function callDeepL(text, apiKey) {
  const res = await doFetch('https://api-free.deepl.com/v2/translate', {
    method: 'POST',
    headers: {
      authorization: 'DeepL-Auth-Key ' + apiKey,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ text: [text], source_lang: 'EN', target_lang: 'ZH' })
  });
  if (!res.ok) throw new Error('DeepL HTTP ' + res.status);
  const json = await res.json();
  return json.translations[0].text;
}

async function callMyMemory(text) {
  const url =
    'https://api.mymemory.translated.net/get?langpair=en%7Czh-CN&q=' + encodeURIComponent(text);
  const res = await doFetch(url, { headers: { 'user-agent': 'AppDock/0.3' } });
  if (!res.ok) throw new Error('MyMemory HTTP ' + res.status);
  const json = await res.json();
  const out = json && json.responseData && json.responseData.translatedText;
  if (!out) throw new Error('MyMemory 无结果');
  if (/MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID/i.test(out)) throw new Error(out.slice(0, 60));
  return out;
}

/**
 * 遇到 HTML 描述的：剥标签 -> 翻译 -> 重新包回段落，保证详情页排版不塌。
 */
function stripHtml(html) {
  const text = html
    .replace(/<\/(p|li|h[1-6])>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
}

function toHtml(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => '<p>' + l.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</p>')
    .join('');
}

/**
 * @param {string} text 英文原文（可含 HTML）
 * @param {{deepLKey?:string, html?:boolean, onProgress?:Function}} opts
 */
async function translateText(text, opts = {}) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  if (/[\u4e00-\u9fa5]/.test(raw.slice(0, 200))) return raw; // 本来就是中文

  const engine = opts.deepLKey ? 'deepl' : 'mymemory';
  const plain = opts.html ? stripHtml(raw) : raw;
  const limit = opts.deepLKey ? 4000 : 450;
  const blocks = chunk(plain, limit);

  const done = new Array(blocks.length).fill(null);
  let cursor = 0;
  let failCount = 0;
  let lastErr = null;

  async function worker() {
    while (cursor < blocks.length) {
      const i = cursor++;
      const src = blocks[i];
      const k = key(src, engine);
      if (cache && cache[k]) {
        done[i] = cache[k];
        continue;
      }
      try {
        const zh = opts.deepLKey ? await callDeepL(src, opts.deepLKey) : await callMyMemory(src);
        done[i] = zh;
        if (cache) cache[k] = zh;
      } catch (err) {
        lastErr = err;
        failCount++;
        done[i] = src; // 失败的块保留英文，别把整段吞掉
      }
      if (typeof opts.onProgress === 'function') {
        opts.onProgress(Math.min(1, (i + 1) / blocks.length));
      }
    }
  }

  // MyMemory 免费额度怕打太急，并发压到 3
  const workers = opts.deepLKey ? 4 : 3;
  await Promise.all(Array.from({ length: Math.min(workers, blocks.length) }, worker));

  if (cache) persist();
  if (failCount && failCount === blocks.length) {
    throw lastErr || new Error('翻译服务不可用');
  }

  const merged = done.filter(Boolean).join(opts.html ? '\n' : ' ');
  return opts.html ? toHtml(merged) : merged;
}

module.exports = { init, translateText, cacheGet, cacheSet };
