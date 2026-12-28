'use strict';

/* ============================================================
   AppDock · 渲染进程
   所有界面都在本地渲染，数据来自打包进应用的 src/data/apps.json
   ============================================================ */

const state = {
  apps: [],
  extras: [],
  categories: [],
  cat: 'all',
  q: '',
  favs: new Set(),
  installed: { deb: [], appimage: [], xz: [] },
  tools: null,
  platform: 'linux',
  current: null,
  busy: false,
  catalog: { total: 0, synced: 0 },
  syncRunning: false
};

const $ = (sel) => document.querySelector(sel);

/* ---------------- 小工具 ---------------- */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function hueOf(str) {
  let h = 0;
  for (let i = 0; i < str.length; i += 1) h = (h * 31 + str.charCodeAt(i)) % 360;
  return h;
}

function initialOf(app) {
  const src = (app.name || app.id || '?').trim();
  return src[0].toUpperCase();
}

/* 有本地图标就用图标，没有就退回首字母色块 */
function letterTile(app) {
  const tile = el('div', 'tile', initialOf(app));
  tile.style.setProperty('--h', String(hueOf(app.name)));
  return tile;
}

function tileOf(app) {
  if (!app.icon) return letterTile(app);
  const img = document.createElement('img');
  img.className = 'tile tile-img';
  img.src = app.icon;
  img.alt = '';
  img.draggable = false;
  img.addEventListener('error', () => img.replaceWith(letterTile(app)));
  return img;
}

/* 内置精选 + 聚合索引全库，按 deb 包名去重，精选条目借用索引里的图标 */
function allApps() {
  const byPkg = new Map();
  for (const e of state.extras) {
    if (e.install && e.install.deb) byPkg.set(e.install.deb, e);
  }

  const seen = new Set();
  const out = [];
  for (const a of state.apps) {
    const pkg = a.install && a.install.deb;
    if (pkg) {
      seen.add(pkg);
      const hit = byPkg.get(pkg);
      out.push(hit && hit.icon && !a.icon ? { ...a, icon: hit.icon } : a);
    } else {
      out.push(a);
    }
  }
  for (const e of state.extras) {
    const pkg = e.install && e.install.deb;
    if (!seen.has(pkg)) out.push(e);
  }
  return out;
}

let toastTimer = null;
function toast(text) {
  const node = $('#toast');
  node.textContent = text;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 1800);
}

/* ---------------- 数据判定 ---------------- */

function methodsOf(app) {
  const list = [];
  if (app.install.deb) list.push('deb');
  if (app.install.apt) list.push('apt');
  if (app.install.snap) list.push('Snap');
  if (app.install.appimage) list.push('AppImage');
  if (app.install.xz) list.push('tar.xz');
  return list;
}

function isInstalled(app) {
  const i = app.install || {};
  if (i.deb && state.installed.deb.includes(i.deb)) return true;
  if (i.apt && state.installed.deb.includes(i.apt)) return true;
  if (i.xz) {
    const key = String(i.xzPkg || '').replace(/[^\w.\-]+/g, '-');
    if ((state.installed.xz || []).includes(key)) return true;
  }
  if (i.appimage) {
    const key = `${app.name.replace(/[^\w.\-]+/g, '-')}.AppImage`.toLowerCase();
    if (state.installed.appimage.some((n) => n.toLowerCase() === key)) return true;
  }
  return false;
}

function commandOf(app) {
  const i = app.install || {};
  if (i.deb && i.url) {
    const safe = String(i.deb || app.name).replace(/[^\w.\-]+/g, '_');
    return `wget -O /tmp/${safe}.deb "${i.url}" && sudo apt install /tmp/${safe}.deb`;
  }
  if (i.apt) return `sudo apt install ${i.apt}`;
  if (i.snap) return `sudo snap install ${i.snap}`;
  if (i.appimage) {
    const name = `${app.name.replace(/[^\w.\-]+/g, '-')}.AppImage`;
    return `wget -O ~/Applications/${name} "${i.appimage}" && chmod +x ~/Applications/${name}`;
  }
  if (i.xz) {
    const name = String(i.xzPkg || app.name).replace(/[^\w.\-]+/g, '-');
    return `wget -O /tmp/${name}.tar.xz "${i.xz}" && mkdir -p ~/.local/opt/${name} && tar -xf /tmp/${name}.tar.xz -C ~/.local/opt/${name}`;
  }
  return `# 请前往官网下载：${app.homepage}`;
}

/* ---------------- 侧栏 ---------------- */

function countByCat(catId) {
  if (catId === 'all') return allApps().length;
  if (catId === 'fav') return state.favs.size;
  if (catId === 'myapps') return allApps().filter((a) => isInstalled(a)).length;
  return allApps().filter((a) => (a.cats || []).includes(catId)).length;
}

/* 分类图标：手绘线性 SVG，矢量无毛边，跟着底片走切任意尺寸都干净 */
const ICON_PATHS = {
  // 应用商店：购物袋
  shop:
    '<path d="M5.8 7.9h12.4l-1 11.2a1.7 1.7 0 0 1-1.7 1.5H8.5a1.7 1.7 0 0 1-1.7-1.5L5.8 7.9z"/>' +
    '<path d="M9.2 8.3V6.9a2.8 2.8 0 0 1 5.6 0v1.4"/>',
  // 装机必备：星
  essential:
    '<path d="M12 3.7l2.65 5.4 5.95.85-4.3 4.2 1.02 5.95L12 17.3l-5.32 2.8 1.02-5.95-4.3-4.2 5.95-.85L12 3.7z"/>',
  // 开发：终端
  dev: '<path d="M4.2 6.5h15.6v11H4.2z"/><path d="M8 10l2.6 2.4L8 14.8"/><path d="M12.6 15h3.4"/>',
  // 设计：钢笔尖
  design:
    '<path d="M12 3.2l4.4 6.1v4.2L12 20.8l-4.4-7.3V9.3L12 3.2z"/><circle cx="12" cy="11" r="1.5"/>',
  // 影音：音符
  media: '<path d="M10 17.2V6.1l8-1.7v10.6"/><circle cx="7.6" cy="17.4" r="2.4"/><circle cx="18" cy="15.4" r="2.4"/>',
  // 办公：文档
  office:
    '<path d="M6.5 3.6h7.2l4.3 4.3v12.5H6.5z"/><path d="M13.4 3.8v4.4h4.4"/><path d="M9 13h6M9 16.4h4.2"/>',
  // 网络：地球
  network:
    '<circle cx="12" cy="12" r="8.4"/><path d="M3.8 12h16.4"/><path d="M12 3.6c2.2 2.4 3.4 5.3 3.4 8.4s-1.2 6-3.4 8.4c-2.2-2.4-3.4-5.3-3.4-8.4s1.2-6 3.4-8.4z"/>',
  // 系统：滑块
  system:
    '<path d="M4.4 8h9M17.2 8h2.4M4.4 16h2.4M11 16h8.6"/><circle cx="15.3" cy="8" r="1.9"/><circle cx="9" cy="16" r="1.9"/>',
  // 游戏：手柄
  game:
    '<path d="M8.4 8.6h7.2a4.2 4.2 0 0 1 4.2 4.2v2.4a2.3 2.3 0 0 1-4.1 1.4l-.9-1.2H9.2l-.9 1.2a2.3 2.3 0 0 1-4.1-1.4v-2.4a4.2 4.2 0 0 1 4.2-4.2z"/><path d="M7.6 12.1h2M8.6 11.1v2"/><circle cx="15.6" cy="12.1" r=".9"/>',
  // 收藏：心
  fav: '<path d="M12 20.3l-6.9-6.6a4.2 4.2 0 0 1 5.9-6l1 1 1-1a4.2 4.2 0 0 1 5.9 6l-6.9 6.6z"/>'
};

const CAT_ICONS = {
  all: 'shop',
  essential: 'essential',
  dev: 'dev',
  design: 'design',
  media: 'media',
  office: 'office',
  network: 'network',
  system: 'system',
  game: 'game',
  fav: 'fav'
};

function svgIcon(name, cls) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls || 'icon-svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = ICON_PATHS[name] || '';
  return svg;
}

const CAT_FILES = { essential: 85, dev: 27, design: 51, media: 79, office: 68, network: 24, system: 88, game: 73, fav: 64, bundled: 37, myapps: 60, github: 92 };
function catGlyph(id, fallback) {
  const badge = el('span', 'cat-badge');
  const img = el('img', 'cat-img');
  if (id === 'all') { img.src = 'ui-icons/app.png'; badge.append(img); return badge; }
  const __n = CAT_FILES[id];
  if (!__n) { img.src = 'ui-icons/app.png'; badge.append(img); return badge; }
  img.src = 'icons96/' + __n + '.png';
  img.alt = '';
  img.draggable = false;
  img.addEventListener('error', () => {
    const name = CAT_ICONS[id] || (id === 'all' ? 'shop' : null);
    if (name) { img.remove(); badge.append(svgIcon(name, 'cat-svg')); }
  });
  badge.append(img);
  return badge;
}

function renderCats() {
  const box = $('#cats');
  box.textContent = '';

  const entries = [{ id: 'all', name: '全部应用', glyph: '⌂' }];
  entries.push({ id: 'bundled', name: '自带应用下载', glyph: '' });
  entries.push({ id: 'myapps', name: '我的应用', glyph: '' });
  for (const c of state.categories) entries.push(c);
  entries.push({ id: 'fav', name: '我的收藏', glyph: '★' });

  for (const c of entries) {
    const btn = el('button', 'cat');
    btn.dataset.kind = c.id;
    if (state.cat === c.id) btn.classList.add('active');
    btn.append(catGlyph(c.id, c.glyph), el('span', 'cat-name', c.name), el('span', 'cat-count', String(countByCat(c.id))));
    btn.addEventListener('click', () => {
      state.cat = c.id;
      renderCats();
      if (c.id === 'myapps') {
        refreshUpdates().then(() => renderGrid()).catch(() => renderGrid());
      } else {
        renderGrid();
      }
    });
    box.append(btn);
  }
}

/* ---------------- 列表 ---------------- */

const updSet = new Set();
let updBusy = false;

async function refreshUpdates() {
  if (updBusy) return;
  updBusy = true;
  try {
    const r = await window.api.listUpdates();
    updSet.clear();
    if (r && r.ok && Array.isArray(r.updates)) {
      for (const u of r.updates) updSet.add(u.id);
    }
  } catch (e) {
    updSet.clear();
  } finally {
    updBusy = false;
  }
}

function visibleApps() {
  const q = state.q.trim().toLowerCase();
  let list = allApps();

  if (state.cat === 'myapps') list = list.filter((a) => isInstalled(a));
  else if (state.cat === 'fav') list = list.filter((a) => state.favs.has(a.id));
  else if (state.cat !== 'all') list = list.filter((a) => (a.cats || []).includes(state.cat));

  if (q) {
    list = list.filter((a) => {
      const hay = [a.name, a.cn, a.desc, a.id, a.install.deb, a.install.apt, (a.tags || []).join(' ')]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }

  list.sort((a, b) => {
    const ai = isInstalled(a) ? 1 : 0;
    const bi = isInstalled(b) ? 1 : 0;
    if (ai !== bi) return bi - ai;
    return a.name.localeCompare(b.name, 'zh-Hans-CN');
  });

  return list;
}

function renderGrid() {
  const grid = $('#grid');
  grid.textContent = '';

  const list = visibleApps();
  const FIXED_CAT = { all: '全部应用', fav: '我的收藏', bundled: '自带应用下载', myapps: '我的应用' };
  const catName = FIXED_CAT[state.cat] || (state.categories.find((c) => c.id === state.cat) || {}).name || '全部应用';

  $('#head-title').textContent = catName;
  $('#head-sub').textContent = state.q
    ? `“${state.q}” 的搜索结果 · ${list.length} 个`
    : `${list.length} 个应用${state.cat === 'fav' ? '，点卡片右侧星标可取消收藏' : ''}`;

  const showSubmit = state.cat === 'all' || !!state.q.trim();
  $('#empty').classList.toggle('hidden', list.length > 0 || showSubmit);

  const oldBar = document.getElementById('upd-bar');
  if (oldBar) oldBar.remove();
  if (state.cat === 'myapps' && updSet.size) {
    const bar = el('div', 'upd-bar');
    bar.id = 'upd-bar';
    const tip = el('span', 'upd-tip', updSet.size + ' 个应用可更新');
    const all = el('button', 'btn primary sm', '全部更新');
    all.addEventListener('click', async () => {
      all.disabled = true;
      all.textContent = '更新中…';
      const ids = Array.from(updSet);
      const r = await window.api.updateApps(ids);
      all.disabled = false;
      all.textContent = '全部更新';
      if (typeof toast === 'function') toast(r && r.ok ? '更新完成' : '更新失败');
      await refreshUpdates();
      renderGrid();
    });
    bar.append(tip, all);
    const sub = $('#head-sub');
    if (sub) sub.insertAdjacentElement('afterend', bar);
  }

  // 全库有几千个，一次全画会卡，先渲染前 240 个
  const MAX = 240;
  const shown = list.slice(0, MAX);
  const frag = document.createDocumentFragment();
  shown.forEach((app, i) => {
    const c = cardOf(app);
    c.style.setProperty('--i', String(Math.min(i, 18)));
    frag.append(c);
  });
  grid.append(frag);
  if (list.length > MAX) {
    grid.append(el('div', 'more-hint', `只显示前 ${MAX} 个，共 ${list.length} 个 · 用搜索或分类缩小范围`));
  }

  if (showSubmit) {
    // 卡本身不是按钮：点卡片什么都不发生，只有下面这颗按钮会跳去开 Issue
    const sub = el('div', 'card submit-card');
    sub.append(el('div', 'submit-title', '没找到你心爱的应用吗？'));
    sub.append(el('div', 'submit-desc', '给我一个仓库地址或包名，我把它加进索引'));
    const btn = el('button', 'btn primary sm submit-btn', '提交你的应用');
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openSubmit();
    });
    sub.append(btn);
    if (!list.length) sub.classList.add('solo');
    grid.append(sub);
  }
}

const REPO = 'zsxydh/eggy-linux-app-shop';

function openSubmit() {
  // 走仓库里的 Issue 表单（.github/ISSUE_TEMPLATE/app-submission.yml），
  // 不是手写 Markdown 正文；标签由表单自己带上
  window.api.openExternal(`https://github.com/${REPO}/issues/new?template=app-submission.yml`);
}

const trCache = new Map();
let autoTranslateOn = true;
const descObserver = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    const node = en.target;
    descObserver.unobserve(node);
    if (!autoTranslateOn) continue;
    const src = node.dataset.src;
    if (!src) continue;
    if (trCache.has(src)) { node.textContent = trCache.get(src); node.classList.add('translated'); continue; }
    window.api.translate(src, false).then((r) => {
      if (r && r.ok && r.zh) {
        trCache.set(src, r.zh);
        node.textContent = r.zh;
        node.classList.add('translated');
      }
    }).catch(() => {});
  }
}, { rootMargin: '160px' });
try { window.api.settingsGet().then((s) => { autoTranslateOn = !s || s.autoTranslate !== false; }).catch(() => {}); } catch (e) { console.warn('translate init failed', e); }
function cardOf(app) {
  const card = el('div', 'card');
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.dataset.id = app.id;

  const top = el('div', 'card-top');
  const tile = tileOf(app);

  const titles = el('div', 'card-titles');
  titles.append(el('div', 'card-name', app.name));
  if (app.cn) titles.append(el('div', 'card-cn', app.cn));

  const fav = el('button', 'fav');
  fav.textContent = state.favs.has(app.id) ? '★' : '☆';
  fav.dataset.on = state.favs.has(app.id) ? '1' : '0';
  fav.title = '收藏';
  if (state.favs.has(app.id)) fav.classList.add('on');
  fav.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFav(app.id);
    const on = state.favs.has(app.id);
    fav.textContent = on ? '★' : '☆';
    fav.dataset.on = on ? '1' : '0';
    fav.classList.toggle('on', on);
    fav.classList.remove('pop');
    void fav.offsetWidth;
    if (on) fav.classList.add('pop');
    flyCard(card, on);
    renderCats();
    if (state.cat === 'fav') renderGrid();
  });

  top.append(tile, titles, fav);

  const desc = el('p', 'card-desc', app.desc || '');
  if (app.desc) { desc.dataset.src = app.desc; setTimeout(() => { try { if (descObserver) descObserver.observe(desc); } catch (e) {} }, 0); }

  const foot = el('div', 'card-foot');
  const methods = methodsOf(app);
  if (isInstalled(app) && state.cat === 'myapps') {
    foot.append(el('span', 'chip installed', '已安装'));
    const ob = el('button', 'btn sm open-btn', '打开');
    ob.addEventListener('click', async (e) => {
      e.stopPropagation();
      ob.disabled = true;
      const r = await window.api.launch(app);
      ob.disabled = false;
      if (!r || !r.ok) toast((r && (r.error || r.hint)) || '打不开');
    });
    foot.append(ob);
  } else if (isInstalled(app)) {
    foot.append(el('span', 'chip installed', '已安装'));
  }
  if (methods.length) foot.append(el('span', 'chip method', methods[0]));
  else foot.append(el('span', 'chip', '官网下载'));
  if ((app.tags || []).length) foot.append(el('span', 'chip', app.tags[0]));

  if (state.cat === 'myapps' && updSet.has(app.id)) {
    foot.append(el('span', 'chip upd', '可更新'));
    const ub = el('button', 'btn sm upd-btn', '更新');
    ub.addEventListener('click', async (e) => {
      e.stopPropagation();
      ub.disabled = true;
      ub.textContent = '…';
      const r = await window.api.updateApps([app.id]);
      if (typeof toast === 'function') toast(r && r.ok ? '已更新' : '更新失败');
      await refreshUpdates();
      renderGrid();
    });
    foot.append(ub);
  }

  if (state.cat === 'myapps' && isInstalled(app)) {
    const un = el('button', 'uninstall');
    un.title = '卸载';
    un.setAttribute('aria-label', '卸载');
    const uimg = el('img');
    uimg.src = 'icons96/57.png';
    uimg.alt = '';
    uimg.draggable = false;
    un.append(uimg);
    un.addEventListener('click', async (e) => {
      e.stopPropagation();
      const ok = await confirmUninstall(app.cn || app.name || app.id);
      if (!ok) return;
      const res = await window.api.uninstall(app);
      if (res && res.ok) {
        card.classList.add('removing');
        setTimeout(() => { card.remove(); renderGrid(); renderCats(); }, 240);
      } else {
        alert((res && (res.error || res.hint)) || '卸载失败');
      }
    });
    foot.append(un);
  }

  card.append(top, desc, foot);
  card.addEventListener('click', () => openDrawer(app));
  card.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showContextMenu(app, e.clientX, e.clientY);
  });
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openDrawer(app);
    }
  });

  return card;
}

function confirmUninstall(name) {
  return new Promise((resolve) => {
    const mask = el('div', 'confirm-mask');
    const box = el('div', 'confirm-box');
    box.append(el('p', '', '确定要卸载「' + name + '」吗？'));
    const row = el('div', 'confirm-row');
    const no = el('button', 'btn', '取消');
    const yes = el('button', 'btn primary', '卸载');
    row.append(no, yes);
    box.append(row);
    mask.append(box);
    document.body.append(mask);
    requestAnimationFrame(() => mask.classList.add('show'));
    const done = (v) => {
      mask.classList.remove('show');
      setTimeout(() => mask.remove(), 200);
      resolve(v);
    };
    no.addEventListener('click', () => done(false));
    yes.addEventListener('click', () => done(true));
    mask.addEventListener('click', (e) => { if (e.target === mask) done(false); });
  });
}

function flyCard(cardEl, adding) {
  const target = document.querySelector('.cat[data-kind="fav"]');
  if (!cardEl || !target) return;
  const a = cardEl.getBoundingClientRect();
  const b = target.getBoundingClientRect();
  const ghost = cardEl.cloneNode(true);
  ghost.classList.add('fly-card');
  ghost.style.animation = 'none';
  ghost.style.left = a.left + 'px';
  ghost.style.top = a.top + 'px';
  ghost.style.width = a.width + 'px';
  ghost.style.height = a.height + 'px';
  document.body.append(ghost);
  const dx = b.left + b.width / 2 - (a.left + a.width / 2);
  const dy = b.top + b.height / 2 - (a.top + a.height / 2);
  const midX = dx * 0.55;
  const midY = dy * 0.55 - 46;
  const frames = adding
    ? [
        { transform: 'translate(0px, 0px) scale(1)', opacity: 1, offset: 0 },
        { transform: 'translate(' + midX + 'px, ' + midY + 'px) scale(0.4)', opacity: 0.92, offset: 0.56 },
        { transform: 'translate(' + dx + 'px, ' + dy + 'px) scale(0.1)', opacity: 0 }
      ]
    : [
        { transform: 'translate(' + dx + 'px, ' + dy + 'px) scale(0.1)', opacity: 0, offset: 0 },
        { transform: 'translate(' + midX + 'px, ' + midY + 'px) scale(0.4)', opacity: 0.92, offset: 0.44 },
        { transform: 'translate(0px, 0px) scale(1)', opacity: 1 }
      ];
  const anim = ghost.animate(frames, {
    duration: 640,
    easing: 'cubic-bezier(0.32, 0.72, 0.32, 1)'
  });
  anim.onfinish = () => {
    ghost.remove();
    const badge = target.querySelector('.cat-badge') || target;
    badge.animate(
      [{ transform: 'scale(1)' }, { transform: 'scale(1.3)' }, { transform: 'scale(1)' }],
      { duration: 340, easing: 'ease-out' }
    );
  };
}

function flyHeart(fromEl, adding) {
  const target = document.querySelector('.cat[data-kind="fav"]');
  if (!target || !fromEl) return;
  const a = fromEl.getBoundingClientRect();
  const b = target.getBoundingClientRect();
  const heart = el('div', 'fly-heart');
  heart.textContent = '\u2665';
  heart.style.left = a.left + a.width / 2 - 9 + 'px';
  heart.style.top = a.top + a.height / 2 - 9 + 'px';
  heart.classList.toggle('off', !adding);
  document.body.append(heart);
  const dx = b.left + b.width / 2 - (a.left + a.width / 2);
  const dy = b.top + b.height / 2 - (a.top + a.height / 2);
  const midX = dx * 0.55;
  const midY = dy * 0.55 - 70;
  const anim = heart.animate(
    [
      { transform: 'translate(0, 0) scale(0.4) rotate(-12deg)', opacity: 0 },
      { transform: 'translate(' + midX + 'px, ' + midY + 'px) scale(1.6) rotate(8deg)', opacity: 1, offset: 0.45 },
      { transform: 'translate(' + dx + 'px, ' + dy + 'px) scale(0.3) rotate(0deg)', opacity: 0 }
    ],
    { duration: 760, easing: 'cubic-bezier(0.3, 0.7, 0.4, 1)' }
  );
  anim.onfinish = () => {
    heart.remove();
    if (!adding) return;
    const badge = target.querySelector('.cat-badge') || target;
    badge.animate(
      [{ transform: 'scale(1)' }, { transform: 'scale(1.28)' }, { transform: 'scale(1)' }],
      { duration: 320, easing: 'ease-out' }
    );
  };
}

function toggleFav(id) {
  if (state.favs.has(id)) state.favs.delete(id);
  else state.favs.add(id);
  localStorage.setItem('appdock.favs', JSON.stringify([...state.favs]));
}

/* ---------------- 详情 ---------------- */

function openDrawer(app) {
  state.current = app;
  const body = $('#drawer-body');
  body.textContent = '';

  const dh = el('div', 'dh');
  const tile = tileOf(app);
  const dhText = el('div', 'dh-text');
  dhText.append(el('h2', '', app.name), el('div', 'dh-cn', app.cn || ''));

  const close = el('button', 'icon-btn', '✕');
  close.title = '关闭';
  close.addEventListener('click', closeDrawer);

  dh.append(tile, dhText, close);

  const srcDesc = app.long || app.desc || '';
  const long = el('p', 'd-long', srcDesc);
  const longWrap = el('div', 'd-long-wrap');
  longWrap.append(long);

  if (srcDesc && !/[\u4e00-\u9fa5]/.test(srcDesc)) {
    const tr = el('button', 'btn tr-btn', '译成中文');
    let zh = null;
    let busy = false;
    tr.addEventListener('click', async () => {
      if (busy) return;
      if (zh) {
        long.textContent = srcDesc;
        tr.textContent = '译成中文';
        zh = null;
        return;
      }
      busy = true;
      tr.textContent = '翻译中…';
      const res = await window.api.translate(srcDesc, false);
      busy = false;
      if (res && res.ok && res.zh) {
        zh = res.zh;
        long.textContent = zh;
        tr.textContent = '显示原文';
      } else {
        tr.textContent = '译成中文';
        toast((res && res.error) || '翻译失败');
      }
    });
    longWrap.prepend(tr);
  }

  const tags = el('div', 'd-tags');
  if (isInstalled(app)) tags.append(el('span', 'chip installed', '已安装'));
  for (const m of methodsOf(app)) tags.append(el('span', 'chip method', m));
  for (const t of app.tags || []) tags.append(el('span', 'chip', t));

  const meta = el('dl', 'meta');
  const sizeMb = Number(app.size) || 0;
  const sizeText = sizeMb > 0 ? `${(sizeMb / 1048576).toFixed(1)} MB` : '软件源里没写体积';
  const rows = [
    ['分类', (app.cats || []).map((c) => (state.categories.find((x) => x.id === c) || {}).name || c).join(' / ')],
    ['安装方式', methodsOf(app).join(' · ') || '官网下载'],
    ['下载体积', sizeText],
    ['软件包', app.install.deb || app.install.apt || app.install.snap || app.install.xzPkg || '—'],
    ['许可证', app.license || '—'],
    ['官网', (app.homepage || '').replace(/^https?:\/\//, '')]
  ];
  for (const [k, v] of rows) {
    const row = el('div', 'meta-row');
    row.append(el('dt', '', k), el('dd', '', v));
    meta.append(row);
  }

  const actions = el('div', 'd-actions');
  const already = isInstalled(app);
  const btnInstall = el('button', 'btn primary', already ? '打开' : '安装');
  const btnCopy = el('button', 'btn', '复制命令');
  const btnSite = el('button', 'btn', '官网');

  btnInstall.addEventListener('click', () => {
    if (already) {
      btnInstall.disabled = true;
      window.api.launch(app).then((r) => {
        btnInstall.disabled = false;
        if (!r || !r.ok) toast((r && (r.error || r.hint)) || '打不开');
      });
      return;
    }
    if (methodsOf(app).length === 0) {
      if (app.homepage) window.api.openExternal(app.homepage);
      return;
    }
    startInstall(app, btnInstall);
  });
  if (!already && methodsOf(app).length === 0) btnInstall.textContent = '前往官网';
  btnCopy.addEventListener('click', () => {
    window.api.copy(commandOf(app));
    toast('命令已复制');
  });
  btnSite.addEventListener('click', () => {
    if (app.homepage) window.api.openExternal(app.homepage);
  });

  actions.append(btnInstall, btnCopy, btnSite);

  if (already) {
    const btnUn = el('button', 'btn', '卸载');
    btnUn.addEventListener('click', async () => {
      const ok = await confirmUninstall(app.cn || app.name || app.id);
      if (!ok) return;
      btnUn.disabled = true;
      btnUn.textContent = '卸载中…';
      const res = await window.api.uninstall(app);
      btnUn.disabled = false;
      btnUn.textContent = '卸载';
      if (res && res.ok) {
        toast('已卸载');
        await refreshProbe();
        renderCats();
        renderGrid();
        closeDrawer();
      } else {
        toast((res && (res.error || res.hint)) || '卸载失败');
      }
    });
    actions.append(btnUn);
  }

  body.append(dh, longWrap);
  if (tags.childElementCount) body.append(tags);
  body.append(meta);
  if (app.note) body.append(el('div', 'd-note', app.note));
  body.append(actions);

  $('#drawer').classList.add('show');
  $('#drawer').setAttribute('aria-hidden', 'false');
  $('#overlay').classList.add('show');
}

function closeDrawer() {
  if (state.busy) {
    toast('安装进行中，先别关');
    return;
  }
  state.current = null;
  $('#drawer').classList.remove('show');
  $('#drawer').setAttribute('aria-hidden', 'true');
  $('#overlay').classList.remove('show');
}

/* ---------------- 安装 ---------------- */

function pushLog(text) {
  const box = $('#d-console');
  const dock = $('#console-dock');
  if (!box || !dock) return;
  dock.classList.add('show');
  dock.classList.remove('min');
  box.textContent += text.endsWith('\n') ? text : `${text}\n`;
  box.scrollTop = box.scrollHeight;
}

// 任何长操作开始前先清屏，标题写清楚在干什么
function resetConsole(title) {
  const box = $('#d-console');
  const dock = $('#console-dock');
  if (!box || !dock) return;
  box.textContent = '';
  const t = $('#cd-title');
  if (t) t.textContent = title || '控制台';
  dock.classList.add('show');
  dock.classList.remove('min');
}

async function startInstall(app, btn) {
  if (state.busy) return;
  state.busy = true;
  btn.disabled = true;
  btn.textContent = '安装中…';

  resetConsole('正在安装 ' + app.name);
  pushLog(`准备安装 ${app.name}\n`);

  await window.api.install(app);
}

async function afterInstall(result) {
  state.busy = false;
  const btn = $('#d-actions-install');
  const drawerBtn = document.querySelector('.d-actions .btn.primary');
  if (drawerBtn) {
    drawerBtn.disabled = false;
    drawerBtn.textContent = '安装';
  }

  if (result && result.ok) {
    pushLog(`\n✓ 安装完成（${result.method}）`);
    toast('安装完成');
    await refreshProbe();
    renderCats();
    renderGrid();
    // 装完就地重画详情，按钮从「安装」变成「打开」并带出卸载
    if (state.current && $('#drawer').classList.contains('show')) openDrawer(state.current);
  } else {
    const msg = (result && (result.error || result.hint)) || '安装失败';
    pushLog(`\n✗ ${msg}`);
    if (result && result.hint && result.error) pushLog(result.hint);
    toast('安装未完成，看看下方日志');
  }
}

/* ---------------- 环境 ---------------- */

async function refreshProbe() {
  try {
    state.installed = await window.api.probe();
  } catch (_) {
    state.installed = { deb: [], appimage: [], xz: [] };
  }
}

function renderEnvBar() {
  const bar = $('#envbar');
  bar.textContent = '';
  bar.classList.remove('hidden');

  if (state.platform !== 'linux') {
    bar.classList.remove('ok');
    bar.textContent = '当前是 ' + state.platform + ' 预览环境，界面可用，安装动作要在 Linux 上才会执行。';
    return;
  }

  if (!state.tools || !state.tools.apt) {
    bar.classList.remove('ok');
    bar.textContent = '未检测到 apt。建议先确认系统是 Debian 系，否则 deb 装不上。';
    return;
  }

  bar.classList.add('ok');
  const parts = [`已装 ${state.installed.deb.length} 个 deb 应用`];
  if (state.tools.apt) parts.push('apt 可用');
  if (state.tools.pkexecUsable) parts.push('提权正常');
  else if (state.tools.pkexec) parts.push('pkexec 已失去 setuid 权限，装不了东西');
  else parts.push('缺少 pkexec，安装可能失败');
  bar.textContent = parts.join(' · ');
}

/* ---------------- 设置面板 ---------------- */

function paintBadge(badge, result) {
  badge.className = 'badge';
  if (result && result.ok) {
    badge.classList.add('good');
    const parts = [`${result.ms}ms`];
    if (typeof result.mbps === 'number') parts.push(`${result.mbps}MB/s`);
    badge.textContent = parts.join(' · ');
  } else if (result && result.error) {
    badge.classList.add('bad');
    badge.textContent = '连不上';
  } else {
    badge.classList.add('bad');
    badge.textContent = result && result.status ? `HTTP ${result.status}` : '不可用';
  }
}

async function openSourceModal() {
  $('#modal-mask').classList.add('show');
  const settings = await window.api.settingsGet();
  lastSettings = settings || {};
  const turbo = settings.turbo !== false;
  if ($('#turbo-toggle')) $('#turbo-toggle').checked = turbo;
  const conns = Math.floor(Number(settings.downloadConnections)) || 256;
  if ($('#dl-conn')) {
    $('#dl-conn').value = String(conns);
    $('#dl-conn').disabled = !turbo;
  }
  const splitKb = Math.max(64, Math.floor(Number(settings.downloadSplitKb)) || 64);
  if ($('#dl-split')) {
    $('#dl-split').value = String(splitKb);
    $('#dl-split').disabled = !turbo;
  }
  if ($('#dl-spark')) {
    $('#dl-spark').value = String(Math.max(1, Math.floor(Number(settings.downloadSparkThreads)) || 32));
    $('#dl-spark').disabled = !turbo;
  }
  if ($('#proxy-input')) $('#proxy-input').value = settings.proxy || '';
  if ($('#auto-tr')) $('#auto-tr').checked = settings.autoTranslate !== false;
  if ($('#opt-tray')) $('#opt-tray').checked = settings.trayResident !== false;
  if ($('#opt-notify')) $('#opt-notify').checked = settings.notifyUpdates !== false;
  if ($('#opt-auto-app')) $('#opt-auto-app').checked = Boolean(settings.autoUpdateApps);
  if ($('#opt-auto-self')) $('#opt-auto-self').checked = Boolean(settings.autoUpdateSelf);
  renderModuleState();
  renderCompTr();
}

/* 本地翻译组件：库和模型不随主包发，用户点了才下到家目录 */
let compTr = null;
let lastSettings = {};

function fmtMB(bytes) {
  return (Number(bytes || 0) / 1048576).toFixed(1);
}

function renderCompTr() {
  if (!window.api.componentStatus) return;
  window.api
    .componentStatus()
    .then((r) => {
      const item = ((r && r.list) || []).find((x) => x.id === 'translate');
      if (!item) return;
      compTr = item;
      const state = $('#comp-tr-state');
      const bar = $('#comp-tr-bar');
      const inst = $('#comp-tr-install');
      const del = $('#comp-tr-remove');
      if (!state) return;
      state.classList.remove('on', 'warn');
      if (bar) bar.classList.add('hidden');
      if (item.ready) {
        state.textContent = '已安装 · 占 ' + item.sizeMb + ' MB · 离线可用';
        state.classList.add('on');
        if (inst) inst.classList.add('hidden');
        if (del) del.classList.remove('hidden');
      } else if (item.installed) {
        state.textContent = '组件文件不完整，建议删掉重下';
        state.classList.add('warn');
        if (inst) inst.classList.remove('hidden');
        if (del) del.classList.remove('hidden');
      } else {
        state.textContent = '未安装 · 下载约 ' + item.downloadMb + ' MB';
        if (inst) inst.classList.remove('hidden');
        if (del) del.classList.add('hidden');
      }
      syncTranslateToggle(item.ready);
    })
    .catch(() => {});
}

/* 组件没装就把自动翻译灰掉：没有本地模型，这个开关开着也没意义 */
function syncTranslateToggle(ready) {
  const box = $('#auto-tr');
  if (!box) return;
  box.disabled = !ready;
  box.checked = ready ? lastSettings.autoTranslate !== false : false;
  autoTranslateOn = box.checked;
  const row = box.closest('.autotr-row');
  if (row) row.classList.toggle('is-off', !ready);
}
/* 下载模块状态：决定 #dl-conn 的上限是 256 还是 1 */
let moduleInfo = { available: false, cap: 1 };

function renderModuleState() {
  window.api
    .moduleStatus()
    .then((info) => {
      moduleInfo = info || moduleInfo;
      const box = $('#mod-state');
      const input = $('#dl-conn');
      if (input) {
        input.max = String(moduleInfo.cap);
        const cur = Number(input.value) || 0;
        if (cur > moduleInfo.cap) input.value = String(moduleInfo.cap);
        input.placeholder = `预分配线程数 1 – ${moduleInfo.cap}`;
      }
      if (box) {
        const eng =
          moduleInfo.lastEngine === 'py'
            ? ' · 上次下载走 py 引擎'
            : '';
        const modeText = moduleInfo.mode === 'native' ? '原生' : 'python';
        box.textContent = moduleInfo.available
          ? `✓ 引擎已就绪（${modeText}），最高 ${moduleInfo.cap} 连接，支持断点续传${eng}`
          : `引擎未就绪（${moduleInfo.reason || '未检测到引擎'}），装好之前无法下载`;
        box.style.color = moduleInfo.available ? 'var(--ok, #58d68d)' : 'var(--muted)';
      }
      // 引擎没好就把超高速那一整块灰掉，别让人对着点不动的开关发呆
      const block = $('#turbo-block');
      if (block) {
        const ready = Boolean(moduleInfo.available);
        block.classList.toggle('is-off', !ready);
        const toggle = $('#turbo-toggle');
        if (toggle) toggle.disabled = !ready;
        const conn = $('#dl-conn');
        if (conn) conn.disabled = !ready || !toggle || !toggle.checked;
        const split = $('#dl-split');
        if (split) split.disabled = !ready || !toggle || !toggle.checked;
        const hint = $('#turbo-hint');
        if (hint) {
          hint.textContent = ready
            ? '多连接分片，单文件最快；关掉则按文件大小自适应'
            : '装好下面的下载引擎才能开';
        }
      }
    })
    .catch(() => {});
}

function closeSourceModal() {
  const mask = $('#modal-mask');
  if (!mask || !mask.classList.contains('show')) return;
  mask.classList.add('closing');
  setTimeout(() => mask.classList.remove('show', 'closing'), 190);
}

/* ---------------- 右键菜单（自绘） ---------------- */
function hideContextMenu() {
  $('#ctxmenu').classList.remove('show');
}

function showContextMenu(app, x, y) {
  const menu = $('#ctxmenu');
  menu.textContent = '';

  const add = (label, fn) => {
    const item = el('button', 'ctx-item', label);
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      hideContextMenu();
      fn();
    });
    menu.append(item);
  };

  add('安装', () => {
    openDrawer(app);
    setTimeout(() => document.querySelector('.d-actions .btn.primary')?.click(), 80);
  });
  add('复制安装命令', () => {
    window.api.copy(commandOf(app));
    toast('命令已复制');
  });
  add(state.favs.has(app.id) ? '取消收藏' : '加入收藏', () => {
    toggleFav(app.id);
    renderCats();
    renderGrid();
  });
  add('查看详情', () => openDrawer(app));
  add('打开官网', () => {
    if (app.homepage) window.api.openExternal(app.homepage);
  });

  menu.classList.add('show');
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
}

/* ---------------- 索引同步 ---------------- */

function updateSyncBox() {
  const note = $('#sync-note');
  if (state.syncRunning) return;
  if (!state.catalog.synced) {
    note.textContent = state.catalog.total ? `可同步 ${state.catalog.total} 个` : '未同步';
  } else {
    note.textContent = `已缓存 ${state.catalog.synced} / ${state.catalog.total || state.catalog.synced}`;
  }
}

async function loadCatalog() {
  try {
    const list = await window.api.catalogList();
    state.extras = Array.isArray(list) ? list : [];
    const st = await window.api.catalogStatus();
    if (st) {
      state.catalog.total = st.total || 0;
      state.catalog.synced = st.synced || 0;
    }
  } catch (_) {
    state.extras = [];
  }
  $('#stat-total').textContent = String(allApps().length);
  renderCats();
  renderGrid();
  updateSyncBox();
}

async function runSync() {
  if (state.syncRunning) {
    window.api.catalogCancel();
    toast('正在停止…');
    return;
  }

  state.syncRunning = true;
  const btn = $('#btn-sync');
  btn.textContent = '停止同步';
  $('#sync-fill').style.width = '0%';
  $('#sync-note').textContent = '准备中…';

  const res = await window.api.catalogSync({});

  state.syncRunning = false;
  btn.textContent = '刷新索引';
  $('#sync-fill').style.width = '0%';

  if (res && res.ok) {
    await loadCatalog();
    toast(`同步完成，更新 ${res.done} 个${res.failed ? `，失败 ${res.failed}` : ''}`);
  } else {
    toast((res && res.error) || '同步失败');
    updateSyncBox();
  }
}

/* ---------------- 启动 ---------------- */

async function boot() {
  const savedTheme =
    (window.api && window.api.themeSync && window.api.themeSync()) ||
    localStorage.getItem('appdock.theme') ||
    'dark';
  document.documentElement.dataset.theme = savedTheme;
  themeIcon(savedTheme);

  const savedFavs = localStorage.getItem('appdock.favs');
  if (savedFavs) {
    try {
      state.favs = new Set(JSON.parse(savedFavs));
    } catch (_) {
      state.favs = new Set();
    }
  }

  const env = await window.api.envInfo();
  state.platform = env.platform;
  $('#ver').textContent = `v${env.appVersion}`;
  if (window.api.debugLog) {
    console.log(`[renderer] 界面就绪 · v${env.appVersion} · ${env.platform}`);
  }

  const data = await window.api.loadData();
  state.apps = (data.apps || []).filter((a) => a && a.install);
  state.categories = data.categories || [];

  state.tools = await window.api.tools();
  await refreshProbe();

  $('#stat-total').textContent = String(state.apps.length);

  renderEnvBar();
  renderCats();
  renderGrid();

  /* 事件绑定 */
  $('#search').addEventListener('input', (e) => {
    state.q = e.target.value;
    renderGrid();
  });

  $('#btn-min').addEventListener('click', () => window.api.minimize());
  $('#btn-max').addEventListener('click', () => window.api.toggleMaximize());
  $('#btn-close').addEventListener('click', () => window.api.close());

  $('#btn-source').addEventListener('click', openSourceModal);
const __autoTr = $('#auto-tr');
if (__autoTr) __autoTr.addEventListener('change', (e) => {
  autoTranslateOn = e.target.checked;
  window.api.settingsSet({ autoTranslate: autoTranslateOn });
});
  $('#modal-close').addEventListener('click', closeSourceModal);
  $('#modal-mask').addEventListener('click', (e) => {
    if (e.target === $('#modal-mask')) closeSourceModal();
  });
  $('#src-apply')?.addEventListener('click', () => {});
  $('#opt-tray')?.addEventListener('change', async (e) => {
    await window.api.settingsSet({ trayResident: e.target.checked });
    toast(e.target.checked ? '关闭窗口后留在托盘' : '关闭窗口即退出');
  });
  $('#opt-notify')?.addEventListener('change', async (e) => {
    await window.api.settingsSet({ notifyUpdates: e.target.checked });
    toast(e.target.checked ? '有新版本会通知你' : '已关闭更新通知');
  });
  $('#opt-auto-app')?.addEventListener('change', async (e) => {
    await window.api.settingsSet({ autoUpdateApps: e.target.checked });
    toast(e.target.checked ? '应用有新版本会自动更新' : '已改为只提示不更新');
  });
  $('#opt-auto-self')?.addEventListener('change', async (e) => {
    await window.api.settingsSet({ autoUpdateSelf: e.target.checked });
    toast(e.target.checked ? '商店有新版本会自动更新' : '已改为只提示不更新');
  });
  $('#dl-conn-save').addEventListener('click', async () => {
    const raw = Number($('#dl-conn').value);
    const limit = moduleInfo.cap || 1;
    const value = Number.isFinite(raw) ? Math.max(1, Math.min(limit, Math.floor(raw))) : limit;
    $('#dl-conn').value = String(value);
    await window.api.settingsSet({ downloadConnections: value });
    if (!moduleInfo.available && raw > 1) {
      toast('模块未装载，当前只能单线程');
      return;
    }
    toast($('#turbo-toggle').checked ? `下载固定 ${value} 连接` : '已保存，开启超高速后才生效');
  });

  $('#dl-split-save')?.addEventListener('click', async () => {
    const raw = Number($('#dl-split').value);
    const value = Number.isFinite(raw) ? Math.max(64, Math.floor(raw)) : 64;
    $('#dl-split').value = String(value);
    await window.api.settingsSet({ downloadSplitKb: value });
    toast(`分片阈值 ${value} KB`);
  });

  $('#dl-spark-save')?.addEventListener('click', async () => {
    const raw = Number($('#dl-spark').value);
    const limit = moduleInfo.cap || 1;
    const value = Number.isFinite(raw) ? Math.max(1, Math.min(Math.max(limit, 1), Math.floor(raw))) : 32;
    $('#dl-spark').value = String(value);
    await window.api.settingsSet({ downloadSparkThreads: value });
    toast(`星火源 ${value} 连接`);
  });

  $('#comp-tr-install')?.addEventListener('click', async () => {
    const bar = $('#comp-tr-bar');
    resetConsole('下载本地翻译组件');
    pushLog('从发布页拉取中…\n');
    if (bar) bar.classList.remove('hidden');
    const r = await window.api.componentInstall('translate');
    renderCompTr();
    toast(r && r.ok ? '本地翻译已就绪，占 ' + r.item.sizeMb + ' MB' : '下载失败，看控制台日志');
  });

  $('#comp-tr-remove')?.addEventListener('click', async () => {
    const r = await window.api.componentRemove('translate');
    renderCompTr();
    toast(r && r.ok ? '组件已删除，描述改走在线翻译' : '删除失败');
  });

  if (window.api.onComponentProgress) {
    window.api.onComponentProgress((p) => {
      const bar = $('#comp-tr-bar');
      const state = $('#comp-tr-state');
      if (!bar || !p || p.id !== 'translate' || !p.total) return;
      const pct = Math.min(100, (p.got / p.total) * 100);
      const fill = bar.firstElementChild;
      if (fill) fill.style.width = pct.toFixed(1) + '%';
      if (state) state.textContent = '下载中 ' + pct.toFixed(0) + '% · ' + fmtMB(p.got) + '/' + fmtMB(p.total) + ' MB · ' + fmtMB(p.speed) + ' MB/s';
    });
  }
  $('#mod-check')?.addEventListener('click', async () => {
    const box = $('#mod-state');
    if (box) box.textContent = '检测中…';
    await renderModuleState();
    toast(moduleInfo.available ? `引擎可用（${moduleInfo.mode === 'native' ? '原生' : 'python'}），上限 ${moduleInfo.cap} 连接` : '引擎未就绪，暂时无法下载');
  });

  $('#mod-install')?.addEventListener('click', async () => {
    resetConsole('安装下载引擎');
    const r = await window.api.moduleInstall();
    await renderModuleState();
    toast(r && r.available ? `引擎已就绪，最高 ${r.cap} 连接` : '安装失败，看控制台日志');
  });

  $('#mod-zip')?.addEventListener('click', async () => {
    const zipPath = await window.api.modulePickZip();
    if (!zipPath) return;
    resetConsole('从压缩包安装下载引擎');
    const r = await window.api.moduleInstallZip(zipPath);
    await renderModuleState();
    toast(r && r.available ? `引擎已就绪，最高 ${r.cap} 连接` : (r && r.reason) || '安装失败');
  });
  $('#turbo-toggle').addEventListener('change', async (e) => {
    const on = e.target.checked;
    $('#dl-conn').disabled = !on;
    if ($('#dl-split')) $('#dl-split').disabled = !on;
    if ($('#dl-spark')) $('#dl-spark').disabled = !on;
    await window.api.settingsSet({ turbo: on });
    toast(on ? '已开启超高速下载' : '已关闭，改回按文件大小自适应');
  });

  $('#proxy-save')?.addEventListener('click', async () => {
    const raw = $('#proxy-input').value.trim();
    if (raw && !/^(socks5|socks4|http|https):\/\//i.test(raw)) {
      toast('代理要带协议头，例如 socks5://127.0.0.1:40000');
      return;
    }
    // 代理存在时多连接分片会被中间人搅乱，自动退回单流
    if (raw) {
      await window.api.settingsSet({ proxy: raw, turbo: false });
      $('#turbo-toggle').checked = false;
      $('#dl-conn').disabled = true;
      if ($('#dl-split')) $('#dl-split').disabled = true;
      if ($('#dl-spark')) $('#dl-spark').disabled = true;
      toast('已走代理 ' + raw + '，超高速下载已关闭');
      return;
    }
    await window.api.settingsSet({ proxy: '' });
    toast('已改为直连');
  });

  const envOut = $('#env-out');
  $('#env-check')?.addEventListener('click', async () => {
    if (!envOut) return;
    envOut.textContent = '检测中…';
    const r = await window.api.checkEnv();
    if (!r || !r.ok) {
      envOut.textContent = (r && r.error) || '检测失败';
      return;
    }
    const miss = Array.isArray(r.missing) ? r.missing : [];
    envOut.textContent = miss.length
      ? '缺少：' + miss.join(' ') + '\n对应软件包：' + (r.packages || []).join(' ')
      : '基础工具都在，不缺东西';
    $('#env-fix')?.classList.toggle('hidden', !miss.length);
  });
  $('#env-fix')?.addEventListener('click', async () => {
    if (!envOut) return;
    const r0 = await window.api.checkEnv();
    const pkgs = (r0 && r0.packages) || [];
    if (!pkgs.length) return;
    resetConsole('补装依赖 ' + pkgs.join(' '));
    envOut.textContent = '正在补装：' + pkgs.join(' ') + ' …（会弹授权窗口）';
    const r = await window.api.ensureDeps(pkgs);
    envOut.textContent = r && r.ok ? '已装好：' + pkgs.join(' ') : ((r && (r.error || r.hint)) || '补装失败');
    if (r && r.ok) $('#env-fix')?.classList.add('hidden');
  });

  const warpOut = $('#warp-out');
  const warpShow = (res) => {
    if (!res) return;
    warpOut.textContent = (res.ok ? '' : '× ') + (res.out || '无输出');
  };

  $('#warp-install').addEventListener('click', async () => {
    resetConsole('安装 Cloudflare WARP');
    pushLog('开始安装 Cloudflare WARP，弹出授权框后请输入管理员密码…\n');
    const res = await window.api.warpInstall();
    warpShow(res);
    pushLog(res && res.ok ? '\n✓ WARP 安装完成\n' : `\n✗ ${(res && res.out) || '安装失败'}\n`);
  });

  // WARP 一律只报成功/失败，原始输出留在下面的命令行里
  const warpFailHint = '失败 · 打开下方命令行看详情，看不懂可以问大肥鱼';
  const warpReport = (res, okText, failText) => {
    if (res && res.ok) {
      pushLog('✓ ' + (okText || '成功') + '\n');
      toast(okText || '成功');
    } else {
      pushLog('✗ ' + ((res && res.out) || '失败') + '\n');
      toast(failText || warpFailHint);
    }
  };

  $('#warp-detect')?.addEventListener('click', async () => {
    resetConsole('检测 WARP');
    const r = await window.api.warpDetect();
    if (r && r.installed) {
      pushLog('路径：' + r.path + '\n');
      pushLog('版本：' + (r.version || '未知') + '\n');
      const box = $('#warp-out');
      if (box) box.textContent = r.version ? 'warp-cli ' + r.version : 'warp-cli 已安装，版本未知';
      toast(r.version ? '检测成功 · 版本 ' + r.version : '检测成功 · 版本未知');
    } else {
      pushLog('未检测到 warp-cli\n');
      const box = $('#warp-out');
      if (box) box.textContent = 'warp-cli：未安装';
      toast('未找到 warp-cli，可点「安装 WARP」');
    }
  });

  $('#warp-status')?.addEventListener('click', async () => {
    resetConsole('查询 WARP 状态');
    const r = await window.api.warpStatus();
    if (r && r.ok) {
      const txt = r.connected ? '成功 · 已连接' : '成功 · 未连接';
      pushLog('✓ ' + (r.text || txt) + '\n');
      toast(txt);
      const box = $('#warp-out');
      if (box) box.textContent = r.connected ? 'WARP：已连接' : 'WARP：未连接';
    } else {
      pushLog('✗ ' + ((r && r.text) || '查询失败') + '\n');
      toast(warpFailHint);
    }
  });

  $('#warp-register')?.addEventListener('click', async () => {
    resetConsole('注册 WARP 设备');
    const r = await window.api.warpRegister();
    if (r && r.ok) {
      pushLog('✓ 注册成功' + (r.account ? '（账号类型 ' + r.account + '）' : '') + '\n');
      toast('成功 · 设备已注册');
    } else {
      pushLog('✗ ' + ((r && r.text) || '注册失败') + '\n');
      toast(warpFailHint);
    }
  });

  // 一条龙开本地代理：切 proxy 模式 → 定端口 → connect → 把地址填进代理框并存下来
  $('#warp-on').addEventListener('click', async () => {
    const port = Math.floor(Number($('#warp-port').value)) || 40000;
    resetConsole('开启 WARP 本地代理');
    const res = await window.api.warpProxyOn(port);
    if (res && res.ok) {
      if ($('#proxy-input')) $('#proxy-input').value = res.proxy;
      await window.api.settingsSet({ proxy: res.proxy, turbo: false });
      if ($('#turbo-toggle')) $('#turbo-toggle').checked = false;
      if ($('#dl-conn')) $('#dl-conn').disabled = true;
      if ($('#dl-split')) $('#dl-split').disabled = true;
      if ($('#dl-spark')) $('#dl-spark').disabled = true;
      if ($('#warp-port')) $('#warp-port').value = String(res.port);
      const box = $('#warp-out');
      if (box) box.textContent = '本地代理：' + res.proxy;
      toast('成功 · 本地代理 ' + res.proxy);
    } else {
      toast(warpFailHint);
    }
  });

  $('#warp-off').addEventListener('click', async () => {
    resetConsole('关闭 WARP 本地代理');
    const res = await window.api.warpProxyOff();
    if (res && res.ok) {
      await window.api.settingsSet({ proxy: '' });
      if ($('#proxy-input')) $('#proxy-input').value = '';
      const box = $('#warp-out');
      if (box) box.textContent = 'WARP：未连接';
      toast('成功 · 已恢复直连');
    } else {
      toast(warpFailHint);
    }
  });

  $('#src-test-all')?.addEventListener('click', () => {});

  function themeIcon(next) {
    const img = $('#btn-theme img');
    if (img) img.src = next === 'dark' ? 'icons96/30.png' : 'icons96/31.png';
  }

  function switchTheme(next, cx, cy) {
    const apply = () => {
      document.documentElement.dataset.theme = next;
      localStorage.setItem('appdock.theme', next);
      window.api.settingsSet({ theme: next });
      themeIcon(next);
    };
    if (!document.startViewTransition) { apply(); return; }
    const x = cx != null ? cx : window.innerWidth - 70;
    const y = cy != null ? cy : 46;
    const r = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    const vt = document.startViewTransition(apply);
    vt.ready.then(() => {
      document.documentElement.animate(
        { clipPath: ['circle(0px at ' + x + 'px ' + y + 'px)', 'circle(' + r + 'px at ' + x + 'px ' + y + 'px)'] },
        { duration: 580, easing: 'cubic-bezier(.4,0,.2,1)', pseudoElement: '::view-transition-new(root)' }
      );
    }).catch(() => {});
  }

  $('#btn-theme').addEventListener('click', (ev) => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    const r = ev.currentTarget.getBoundingClientRect();
    switchTheme(next, r.left + r.width / 2, r.top + r.height / 2);
  });

  $('#overlay').addEventListener('click', closeDrawer);

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      $('#search').focus();
      $('#search').select();
    }
    if (e.key === 'Escape') {
      closeDrawer();
      closeSourceModal();
      hideContextMenu();
      $('#search').blur();
    }
  });

  window.api.onInstallLog((text) => pushLog(text));
  window.api.onInstallDone((result) => afterInstall(result));

  $('#cd-clear')?.addEventListener('click', () => {
    const box = $('#d-console');
    if (box) box.textContent = '';
  });
  $('#cd-copy')?.addEventListener('click', () => {
    const box = $('#d-console');
    window.api.copy(box ? box.textContent : '');
    toast('日志已复制');
  });
  $('#cd-close')?.addEventListener('click', () => {
    const dock = $('#console-dock');
    if (dock) {
      dock.classList.remove('show', 'min');
      dock.classList.add('closing');
      setTimeout(() => dock.classList.remove('closing'), 200);
    }
  });

  $('#btn-sync').addEventListener('click', runSync);

  const updOpen = document.getElementById('upd-open');
  const updInstall = document.getElementById('upd-install');
  let updUrl = '';
  let updDeb = '';
  async function runUpdateCheck(silent) {
    const out = document.getElementById('upd-out');
    if (!silent && out) out.textContent = '正在检查…';
    const r = await window.api.checkUpdate();
    if (!out) return;
    if (r && r.ok) {
      if (r.newer) {
        out.textContent = '发现新版本 ' + r.latest + '（当前 ' + r.current + '）';
        updUrl = r.url || '';
        updDeb = r.deb || '';
        if (updOpen && updUrl) updOpen.classList.remove('hidden');
        if (updInstall) updInstall.classList.toggle('hidden', !updDeb);
        if (silent && typeof toast === 'function') toast('发现新版本 ' + r.latest);
      } else {
        out.textContent = '已是最新版本 ' + r.current;
        if (updOpen) updOpen.classList.add('hidden');
        if (updInstall) updInstall.classList.add('hidden');
      }
    } else {
      out.textContent = '当前版本 ' + ((r && r.current) || '?') + ' · ' + ((r && r.error) || '检查失败');
    }
  }
  const updBtn = document.getElementById('upd-check');
  if (updBtn) updBtn.addEventListener('click', () => runUpdateCheck(false));
  if (updOpen) updOpen.addEventListener('click', () => { if (updUrl) window.api.openExternal(updUrl); });
  if (updInstall) {
    updInstall.addEventListener('click', async () => {
      if (!updDeb) return;
      updInstall.disabled = true;
      updInstall.textContent = '安装中…';
      // 更新也是安装，一样要开命令窗实时看进度
      resetConsole('一键更新商店自身');
      const r = await window.api.installUpdate(updDeb);
      updInstall.disabled = false;
      updInstall.textContent = '一键更新';
      if (typeof toast === 'function') toast(r && r.ok ? '更新完成，重开应用生效' : (r && r.error) || '更新失败');
    });
  }
  setTimeout(() => { runUpdateCheck(true).catch(() => {}); }, 3000);

  window.api.onCatalogProgress((p) => {
    const note = $('#sync-note');
    if (!p) return;
    if (p.phase === 'list') {
      note.textContent = '拉取应用列表…';
    } else if (p.phase === 'apps') {
      const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
      $('#sync-fill').style.width = `${pct}%`;
      note.textContent = `${p.done}/${p.total} ${p.current || ''}`;
    } else if (p.phase === 'done') {
      $('#sync-fill').style.width = '100%';
      note.textContent = p.message || '完成';
      if (p.silent) loadCatalog();
    } else if (p.phase === 'error') {
      note.textContent = p.message || '同步失败';
      $('#sync-fill').style.width = '0%';
    }
  });

  document.addEventListener('click', hideContextMenu);
  document.addEventListener('scroll', hideContextMenu, true);
  window.addEventListener('resize', hideContextMenu);

  // 主进程启动时拉完索引会广播一次，这里静默刷新列表
  window.api.onCatalogRefreshed((p) => {
    loadCatalog().then(() => {
      if (p && p.total) toast(`索引已就绪，共 ${p.total} 个应用`);
    }).catch(() => {});
  });

  // 后台驻留进程查到的更新，实时反映到界面上
  window.api.onUpdatesPush((p) => {
    if (!p) return;
    const ups = Array.isArray(p.updates) ? p.updates : [];
    updSet.clear();
    for (const u of ups) updSet.add(u.id);
    if (state.cat === 'myapps') renderGrid();
    if (p.self && p.self.ok && p.self.newer) {
      const out = document.getElementById('upd-out');
      if (out) out.textContent = '发现新版本 ' + p.self.latest + '（当前 ' + p.self.current + '）';
      const ins = document.getElementById('upd-install');
      if (ins && p.self.deb) ins.classList.remove('hidden');
      if (p.self.deb) updDeb = p.self.deb;
    }
  });

  await loadCatalog();
}

boot();
