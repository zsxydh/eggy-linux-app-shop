'use strict';

const { app, BrowserWindow, ipcMain, shell, clipboard, protocol, session, Tray, Menu, nativeImage, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { execFile, spawn } = require('node:child_process');
const installer = require('./installer');
const downloader = require('./downloader');
const { IndexStore } = require('./indexStore');
const translate = require('./translate');
const background = require('./background');

const DATA_FILE = path.join(__dirname, '..', 'data', 'apps.json');

// 固定用户数据目录：productName 改过之后默认路径会跟着变成中文目录，
// 缓存、设置、图标就全"丢"了。这里钉死在 AppDock，避免中文路径踩坑。
app.setPath('userData', path.join(app.getPath('appData'), 'AppDock'));
const isDev = process.argv.includes('--dev');

let win = null;
let catalog = null;

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');

const SETTINGS_DEFAULTS = {
  turbo: true,
  downloadConnections: 256,
  trayResident: true,
  notifyUpdates: true,
  autoUpdateApps: false,
  autoUpdateSelf: false
};

function readSettings() {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) || {};
  } catch (_) {
    saved = {};
  }
  return { ...SETTINGS_DEFAULTS, ...saved };
}

function writeSettings(patch) {
  const next = { ...readSettings(), ...(patch || {}) };
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2));
  return next;
}

// 鏈湴鍥炬爣璧拌嚜瀹氫箟鍗忚锛岀渷寰楀紑 file:// 鏉冮檺
protocol.registerSchemesAsPrivileged([
  { scheme: 'appdock-icon', privileges: { standard: true, secure: true, supportsFetchAPI: true } }
]);

function createWindow() {
  // shot mode renders off-screen: no window, no taskbar entry, no focus steal
  const shotMode = process.argv.includes('--shot');
  win = new BrowserWindow({
    width: 1260,
    height: 860,
    minWidth: 980,
    minHeight: 660,
    show: false,
    frame: false,
    skipTaskbar: shotMode,
    // 鎴浘鏃舵妸绐楀彛鎸埌灞忓箷澶栵細鍙鎵嶄細鍚堟垚 fixed 娴眰锛屼絾浜哄湪灞忓箷涓婄湅涓嶅埌
    ...(shotMode ? { x: -4000, y: -4000 } : {}),
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    title: 'eggy 应用商店',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (!shotMode) win.once('ready-to-show', () => win.show());
  if (isDev) win.webContents.openDevTools({ mode: 'detach' });

  // 鐢熸垚鐣岄潰棰勮鎴浘锛歟lectron . --shot preview.png [--shot-detail]
  const shotIndex = process.argv.indexOf('--shot');
  if (shotIndex !== -1 && process.argv[shotIndex + 1]) {
    const target = path.resolve(process.argv[shotIndex + 1]);
    const withDetail = process.argv.includes('--shot-detail');
    const withSource = process.argv.includes('--shot-source');
    const withCtx = process.argv.includes('--shot-ctx');
    const withSpeed = process.argv.includes('--shot-speed');
    const withTurbo = process.argv.includes('--shot-turbo');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          // 鎴浘榛樿娣辫壊锛屽彧鏀?DOM锛岀粷涓嶅啓 localStorage 鈥斺€?閭ｄ細瑕嗙洊鐢ㄦ埛鑷繁閫夌殑涓婚
          const shotTheme = process.argv.includes('--shot-light') ? 'light' : 'dark';
          await win.webContents.executeJavaScript(
            `document.documentElement.dataset.theme='${shotTheme}';`
          );
          if (process.argv.includes('--shot-en')) {
            await win.webContents.executeJavaScript(`(() => {
              const c = [...document.querySelectorAll('.cat')].find((x) =>
                x.textContent.includes('开发')
              );
              if (c) c.click();
            })()`);
            await sleep(1000);
          }
          if (withDetail) {
            await win.webContents.executeJavaScript("document.querySelector('.card')?.click()");
            await sleep(600);
          }
          if (withSource || withSpeed) {
            await win.webContents.executeJavaScript("document.getElementById('btn-source')?.click()");
            await sleep(900);
          }
          if (withSpeed) {
            await sleep(2000);
          }
          if (withTurbo) {
            // only touch UI state, never the saved config
            await win.webContents.executeJavaScript(`(() => {
              const t = document.getElementById('turbo-toggle');
              const n = document.getElementById('dl-conn');
              if (t) t.checked = true;
              if (n) { n.disabled = false; n.value = '256'; }
            })()`);
            await sleep(400);
          }
          if (process.argv.includes('--shot-dock')) {
            // 只摆一份假日志出来看样式，不碰真实安装流程
            await win.webContents.executeJavaScript(`(() => {
              const dock = document.getElementById('console-dock');
              const body = document.getElementById('d-console');
              const title = document.getElementById('cd-title');
              if (title) title.textContent = '正在安装 360 安全卫士（Linux）';
              if (body) body.textContent = [
                '$ dpkg-deb -I /tmp/appdock/360safe.deb',
                'Depends: libgtk-3-0, libnotify4, libnss3, libxss1',
                '> 已安装依赖：libgtk-3-0 libnotify4 libnss3',
                '> 下载模块就绪，128 连接',
                '   74% 126.9/169.7 MB  4.48 MB/s  128 连接',
                '   92% 156.1/169.7 MB  4.91 MB/s  128 连接',
                '✓ 下载完成 169.7 MB，128 连接，34.6 秒，均速 4.91 MB/s（模块引擎）',
                '$ dpkg -i /tmp/appdock/360safe.deb',
                '正在解压 360safe (12.0.0.7601) ...',
                '正在设置 360safe (12.0.0.7601) ...',
                '✓ 360 安全卫士（Linux） 安装完成'
              ].join('\\n');
              if (dock) { dock.classList.add('show'); dock.classList.remove('min'); }
            })()`);
            await sleep(500);
          }
          if (withCtx) {            await win.webContents.executeJavaScript(`(() => {
              const card = document.querySelector('.card');
              if (!card) return;
              const r = card.getBoundingClientRect();
              card.dispatchEvent(new MouseEvent('contextmenu', {
                bubbles: true,
                clientX: Math.round(r.left + r.width / 2),
                clientY: Math.round(r.top + r.height / 2)
              }));
            })()`);
            await sleep(500);
          }
          // hidden windows skip compositing fixed layers; showInactive keeps focus elsewhere
          if (!win.isVisible()) {
            win.showInactive();
            await sleep(400);
          }
          const image = await win.webContents.capturePage();
          fs.writeFileSync(target, image.toPNG());
          console.log(`screenshot: ${target}`);
        } catch (err) {
          console.error('screenshot failed', err);
        }
        app.quit();
      }, 4000);
    });
  }

  // external links go to the system browser, never a new window
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  // 驻留后台时点关闭只收进托盘，不真退出；真想退出用托盘菜单
  win.on('close', (e) => {
    const s = readSettings();
    if (s.trayResident && tray && !app.isQuitting && !shotMode) {
      e.preventDefault();
      win.hide();
    }
  });

  // 索引刷新由 whenReady 里的 catalog.refresh() 统一负责，这里不再重复拉
}

// Linux：装好后第一次启动时，在用户桌面放一个启动快捷方式
function ensureDesktopShortcut() {
  if (process.platform !== 'linux' || isDev) return;
  if (process.env.APPIMAGE) return; // AppImage 路径是临时的，不适合作桌面入口
  try {
    const home = require('node:os').homedir();
    let desk = path.join(home, 'Desktop');
    try {
      const conf = fs.readFileSync(path.join(home, '.config', 'user-dirs.dirs'), 'utf8');
      const m = conf.match(/^XDG_DESKTOP_DIR="?([^"\n]+)"?/m);
      if (m && m[1]) desk = m[1].replace('$HOME', home);
    } catch (_) {}
    if (!fs.existsSync(desk)) {
      const alt = path.join(home, '桌面');
      if (fs.existsSync(alt)) desk = alt;
      else return;
    }
    const target = path.join(desk, 'eggy-appdock.desktop');
    if (fs.existsSync(target)) return;
    const text = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=eggy 应用商店',
      'Comment=Linux 应用商店',
      'Exec="' + process.execPath + '" %U',
      'Icon=appdock',
      'Terminal=false',
      'Categories=System;PackageManager;',
      'StartupWMClass=AppDock',
      'StartupNotify=true'
    ].join('\n') + '\n';
    fs.writeFileSync(target, text);
    try { fs.chmodSync(target, 0o755); } catch (_) {}
    execFile('gio', ['set', target, 'metadata::trusted', 'true'], () => {});
  } catch (_) {}
}

app.whenReady().then(() => {
  // 下载模块要靠这个找 userData，放在最前面
  process.env.APPDOCK_USERDATA = app.getPath('userData');

  // 启动先自检关键导出，别等到用户点按钮才发现某个函数没挂上
  const need = ['probe', 'detectTools', 'checkEnv', 'ensureDeps', 'install', 'installDeb', 'uninstall', 'listUpdates', 'updatePackages', 'cancel'];
  const miss = need.filter((k) => typeof installer[k] !== 'function');
  if (miss.length) console.error('[appdock] installer 缺少导出：' + miss.join(', '));
  const minfo = downloader.moduleStatus();
  console.log('[appdock] 下载模块：' + (minfo.available ? '就绪，上限 ' + minfo.cap : '未就绪（' + minfo.reason + '），上限 ' + minfo.cap));

  const settings = readSettings();
  translate.init(app.getPath('userData'));
  applyProxy(settings);
  catalog = new IndexStore(path.join(app.getPath('userData'), 'index'), {
    fallback: path.join(__dirname, '..', 'data', 'index-fallback.json')
  }).load();

  // 每次启动拉一次，失败就用本地缓存，不阻塞开窗
  catalog
    .refresh()
    .then((r) => {
      if (r && r.ok && win && !win.isDestroyed()) {
        win.webContents.send('catalog:refreshed', { total: r.total, source: r.source });
      }
    })
    .catch(() => {});

  protocol.handle('appdock-icon', async (request) => {
    try {
      const url = new URL(request.url);
      const name = path.basename(decodeURIComponent(url.pathname));
      if (!name.endsWith('.png')) return new Response('', { status: 404 });
      const cached = path.join(catalog.iconDir, name);
      if (fs.existsSync(cached)) {
        return new Response(fs.readFileSync(cached), {
          headers: { 'content-type': 'image/png', 'cache-control': 'max-age=604800' }
        });
      }
      const pkg = name.replace(/\.png$/, '');
      const remote = catalog.iconUrl(pkg);
      if (!remote) return new Response('', { status: 404 });
      const res = await fetch(remote, { headers: { 'user-agent': 'AppDock/1.0' } });
      if (!res.ok) return new Response('', { status: 404 });
      const buf = Buffer.from(await res.arrayBuffer());
      try {
        fs.writeFileSync(cached, buf);
      } catch (_) {}
      return new Response(buf, {
        headers: { 'content-type': 'image/png', 'cache-control': 'max-age=604800' }
      });
    } catch (_) {
      return new Response('', { status: 400 });
    }
  });

  ensureDesktopShortcut();
  createWindow();
  createTray();
  background.start({
    getSettings: readSettings,
    isLinux: () => process.platform === 'linux',
    checkSelf: () => checkSelfUpdate(),
    checkApps: () => installer.listUpdates(catalog ? catalog.list() : []),
    applySelf: (deb) =>
      installer.installDeb(
        { name: 'eggy 应用商店', install: { deb: 'appdock-update', url: deb } },
        () => {},
        downloadConnections()
      ),
    applyApps: (ids) => installer.updatePackages(ids, () => {}, catalog ? catalog.list() : []),
    focus: () => {
      if (!win || win.isDestroyed()) createWindow();
      else {
        win.show();
        win.focus();
      }
    },
    onPush: (payload) => {
      if (win && !win.isDestroyed()) win.webContents.send('updates:push', payload);
    }
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

let tray = null;
function createTray() {
  if (tray) return;
  try {
    const iconPath = path.join(__dirname, '..', '..', 'build', 'icon.png');
    let img = nativeImage.createFromPath(iconPath);
    if (img.isEmpty()) return;
    img = img.resize({ width: 22, height: 22 });
    tray = new Tray(img);
    tray.setToolTip('eggy 应用商店');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: '打开 eggy 应用商店',
          click: () => {
            if (!win || win.isDestroyed()) createWindow();
            else {
              win.show();
              win.focus();
            }
          }
        },
        {
          label: '立即检查更新',
          click: () => background.tick(true)
        },
        { type: 'separator' },
        {
          label: '退出',
          click: () => {
            app.isQuitting = true;
            app.quit();
          }
        }
      ])
    );
    tray.on('click', () => {
      if (!win || win.isDestroyed()) return createWindow();
      if (win.isVisible()) win.hide();
      else {
        win.show();
        win.focus();
      }
    });
  } catch (_) {
    tray = null;
  }
}

app.on('window-all-closed', () => {
  const s = readSettings();
  if (process.platform !== 'darwin' && !(s.trayResident && tray)) app.quit();
});

/* ---------------- 绐楀彛鎺у埗 ---------------- */

const senderWin = (event) => BrowserWindow.fromWebContents(event.sender) || win;

ipcMain.on('win:minimize', (e) => senderWin(e).minimize());
ipcMain.on('win:toggle-maximize', (e) => {
  const w = senderWin(e);
  w.isMaximized() ? w.unmaximize() : w.maximize();
});
ipcMain.on('win:close', (e) => senderWin(e).close());

/* ---------------- 鏁版嵁 ---------------- */

ipcMain.handle('data:load', () => {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    return { version: 0, apps: [], error: String(err && err.message) };
  }
});

ipcMain.handle('env:info', () => ({
  appVersion: app.getVersion(),
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
  platform: process.platform,
  arch: process.arch
}));

/* ---------------- 绯荤粺鑳藉姏 ---------------- */

ipcMain.handle('sys:probe', async () => installer.probe());
ipcMain.handle('sys:tools', async () => installer.detectTools());
ipcMain.handle('sys:checkEnv', async () => installer.checkEnv());
ipcMain.handle('sys:ensureDeps', async (event, pkgs) => {
  const log = (text) => {
    if (!event.sender.isDestroyed()) event.sender.send('install:log', String(text));
  };
  try {
    return await installer.ensureDeps(pkgs, log);
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// 下载模块状态：装了就能开多线程，没装只能单线程
ipcMain.handle('module:status', async () => {
  const info = downloader.refresh(app.getPath('userData'));
  return {
    available: info.available,
    installed: info.installed,
    cap: info.cap,
    python: info.python,
    script: info.script,
    reason: info.reason
  };
});

// 装模块 = 把随包的 eggy_dl.py 铺到 userData/downloader，顺手补齐 python3
ipcMain.handle('module:install', async (event) => {
  const log = (text) => {
    if (!event.sender.isDestroyed()) event.sender.send('install:log', String(text));
  };
  try {
    let info = downloader.refresh(app.getPath('userData'));
    if (!info.python) {
      log('› 缺少 python3，开始安装…\n');
      await installer.ensureDeps(['python3'], log);
      info = downloader.refresh(app.getPath('userData'));
    }
    log('› 释放下载模块脚本…\n');
    info = downloader.install(app.getPath('userData'));
    if (info.available) log('✓ 下载模块就绪，最高 ' + info.cap + ' 连接\n');
    else log('✗ 模块仍不可用：' + info.reason + '\n');
    return {
      available: info.available,
      installed: info.installed,
      cap: info.cap,
      python: info.python,
      script: info.script,
      reason: info.reason
    };
  } catch (err) {
    return { available: false, installed: false, cap: 1, reason: String((err && err.message) || err) };
  }
});

// 从用户挑的 zip 装模块
ipcMain.handle('module:pickZip', async () => {
  const res = await dialog.showOpenDialog({
    title: '选择下载模块压缩包',
    filters: [{ name: '下载模块', extensions: ['zip'] }],
    properties: ['openFile']
  });
  if (res.canceled || !res.filePaths.length) return '';
  return res.filePaths[0];
});

ipcMain.handle('module:installZip', async (event, zipPath) => {
  try {
    const info = downloader.installFromZip(app.getPath('userData'), zipPath);
    return {
      available: info.available,
      installed: info.installed,
      cap: info.cap,
      python: info.python,
      script: info.script,
      reason: info.reason
    };
  } catch (err) {
    return { available: false, installed: false, cap: 1, reason: String((err && err.message) || err) };
  }
});

ipcMain.handle('module:uninstall', async () => {
  const info = downloader.uninstall(app.getPath('userData'));
  return { available: info.available, installed: info.installed, cap: info.cap, reason: info.reason };
});

ipcMain.handle('sys:install', async (event, item) => {
  const log = (text) => {
    if (!event.sender.isDestroyed()) event.sender.send('install:log', String(text));
  };
  try {
    const result = await installer.install(item, { log, connections: downloadConnections() });
    if (!event.sender.isDestroyed()) event.sender.send('install:done', result);
    return result;
  } catch (err) {
    const result = { ok: false, error: String(err && err.message) };
    if (!event.sender.isDestroyed()) event.sender.send('install:done', result);
    return result;
  }
});

ipcMain.on('sys:cancel', () => installer.cancel());

ipcMain.handle('apps:updates', async () => installer.listUpdates(catalog.list()));

ipcMain.handle('apps:update', async (event, ids) => {
  const log = (text) => {
    if (!event.sender.isDestroyed()) event.sender.send('install:log', String(text));
  };
  try {
    return await installer.updatePackages(ids, log, catalog.list());
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('sys:uninstall', async (event, item) => {
  const log = (text) => {
    if (!event.sender.isDestroyed()) event.sender.send('install:log', String(text));
  };
  try {
    const result = await installer.uninstall(item, { log });
    if (!event.sender.isDestroyed()) event.sender.send('install:done', result);
    return result;
  } catch (err) {
    return { ok: false, error: String(err && err.message) };
  }
});

/* ---------------- 聚合索引 ---------------- */

ipcMain.handle('catalog:status', () => (catalog ? catalog.status() : null));
ipcMain.handle('catalog:list', () => (catalog ? catalog.list() : []));

ipcMain.handle('catalog:ensure', async () => ({ ok: true, skipped: true }));

ipcMain.handle('catalog:sync', async (event) => {
  if (!catalog) return { ok: false, error: '索引未初始化' };
  const send = (payload) => {
    if (!event.sender.isDestroyed()) event.sender.send('catalog:progress', payload);
  };
  send({ phase: 'list', done: 0, total: 0, message: '拉取聚合索引' });
  const res = await catalog.refresh();
  send({ phase: 'done', done: res.total || 0, total: res.total || 0, message: res.ok ? `索引已更新，共 ${res.total} 个应用` : '拉取失败，继续用本地缓存' });
  return res;
});

ipcMain.on('catalog:cancel', () => {});

/* ---------------- 璁剧疆 ---------------- */

function cmpVer(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

async function checkSelfUpdate() {
  const cur = app.getVersion();
  const repo = 'zsxydh/eggy-linux-app-shop';
  try {
    const { net } = require('electron');
    const res = await net.fetch('https://api.github.com/repos/' + repo + '/releases/latest', {
      headers: { 'User-Agent': 'appdock', Accept: 'application/vnd.github+json' }
    });
    if (!res.ok) {
      return { ok: false, current: cur, error: res.status === 404 ? '发布页还没有版本' : 'HTTP ' + res.status };
    }
    const rel = await res.json();
    const latest = String(rel.tag_name || '').replace(/^v/i, '');
    const newer = cmpVer(latest, cur) > 0;
    let deb = '';
    for (const a of Array.isArray(rel.assets) ? rel.assets : []) {
      if (/\.deb$/i.test(String(a.name || ''))) {
        deb = String(a.browser_download_url || '');
        break;
      }
    }
    return {
      ok: true,
      current: cur,
      latest,
      newer,
      deb,
      url: String(rel.html_url || ''),
      notes: String(rel.body || '').slice(0, 800)
    };
  } catch (e) {
    return { ok: false, current: cur, error: String((e && e.message) || e) };
  }
}

// 统一按超高速设置的线程数走；模块没装时上限只能到 8
function downloadConnections() {
  const s = readSettings();
  if (!s.turbo) return 0;
  const want = Math.floor(Number(s.downloadConnections) || 0) || 128;
  return Math.max(1, Math.min(downloader.cap(), want));
}

ipcMain.handle('update:check', async () => checkSelfUpdate());

// 下载新版 deb 并交给系统安装器，走的是和装应用同一条链路
ipcMain.handle('update:install', async (event, url) => {
  const log = (text) => {
    if (!event.sender.isDestroyed()) event.sender.send('install:log', String(text));
  };
  try {
    const target = String(url || '');
    if (!/^https:\/\//i.test(target)) return { ok: false, error: '无效的更新地址' };
    const r = await installer.installDeb(
      { name: 'eggy 应用商店', install: { deb: 'appdock-update', url: target } },
      log,
      downloadConnections()
    );
    if (r && r.ok) {
      if (!event.sender.isDestroyed()) event.sender.send('install:done', r);
      // 新包已经落到系统里，直接重启拉起来，省得用户自己关开
      app.relaunch();
      setTimeout(() => app.exit(0), 800);
    }
    return r;
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.on('shell:open-external', (_e, url) => {
  const u = String(url || '');
  if (/^https?:\/\//i.test(u)) require('electron').shell.openExternal(u);
});

ipcMain.handle('settings:get', () => readSettings());

// 涓婚瑕佸悓姝ヨ锛氬紓姝ヤ細璁╃獥鍙ｅ厛闂竴涓嬫繁鑹插啀鍙樼櫧
ipcMain.on('settings:theme-sync', (e) => {
  try {
    e.returnValue = String(readSettings().theme || '');
  } catch (_) {
    e.returnValue = '';
  }
});

ipcMain.handle('settings:set', (_e, patch) => {
  const next = writeSettings(patch);
  if (patch && 'proxy' in patch) applyProxy(next);
  return next;
});

/* ---------------- 浠ｇ悊锛氳蛋绯荤粺 --------- */

function applyProxy(s) {
  const rules = String((s && s.proxy) || '').trim();
  const cfg = rules ? { proxyRules: rules, proxyBypassRules: '<local>' } : { mode: 'direct' };
  return session.defaultSession.setProxy(cfg).catch(() => {});
}

/* ---------------- WARP 鎺у埗 ---------------- */

const WARP_ALLOWED = new Set([
  'status',
  'connect',
  'disconnect',
  'reconnect',
  'registration new',
  'registration show',
  'registration delete',
  'mode warp',
  'mode doh',
  'mode warp+doh',
  'mode proxy',
  'proxy port',
  'tunnel stats'
]);

ipcMain.handle('warp:install', async (event) => {
  if (process.platform !== 'linux') {
    return { ok: false, out: 'Cloudflare WARP 只能在 Linux 上安装，当前系统是 ' + process.platform + '。' };
  }
  const log = (t) => {
    if (event && event.sender && !event.sender.isDestroyed()) event.sender.send('install:log', String(t));
  };
  const run = (cmd, args) => new Promise((resolve) => {
    execFile(cmd, args, { timeout: 900000, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      const out = [stdout, stderr].filter(Boolean).join('\n').trim();
      if (err) resolve({ ok: false, out: out || String(err.message) });
      else resolve({ ok: true, out: out || '安装完成' });
    });
  });

  // 公钥直接用 Electron/Node 的 fetch 抓，不走 curl —— 精简系统上 curl 常常没装，
  // 管道一空 gpg 就会报「找不到有效的 openpgp 数据」。
  log('› 下载 Cloudflare WARP 公钥\n');
  let key;
  try {
    const res = await require('electron').net.fetch('https://pkg.cloudflareclient.com/pubkey.gpg', {
      headers: { 'user-agent': 'AppDock' }
    });
    if (!res.ok) return { ok: false, out: '下载 WARP 公钥失败：HTTP ' + res.status };
    key = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    return { ok: false, out: '下载 WARP 公钥失败：' + String((e && e.message) || e) };
  }
  if (!key || !key.length) return { ok: false, out: 'WARP 公钥内容为空，检查网络或代理' };

  const tmpKey = path.join(require('node:os').tmpdir(), 'cloudflare-warp-key.gpg');
  fs.writeFileSync(tmpKey, key);

  let codename = '';
  try {
    const osr = fs.readFileSync('/etc/os-release', 'utf8');
    const m = osr.match(/^VERSION_CODENAME=(.*)$/m);
    if (m) codename = m[1].trim().replace(/^["']|["']$/g, '');
  } catch (_) {}
  if (!codename) codename = 'stable';

  const script = [
    `install -m 0644 '${tmpKey.replace(/'/g, "'\\''")}' /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg`,
    `printf '%s\\n' 'deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ ${codename} main' > /etc/apt/sources.list.d/cloudflare-client.list`,
    'apt-get update',
    'DEBIAN_FRONTEND=noninteractive apt-get install -y cloudflare-warp'
  ].join(' && ');

  log('› 写入签名并安装 cloudflare-warp\n');
  let r;
  if (fs.existsSync('/usr/bin/pkexec')) r = await run('pkexec', ['bash', '-c', script]);
  else if (fs.existsSync('/usr/bin/sudo')) r = await run('sudo', ['-n', 'bash', '-c', script]);
  else return { ok: false, out: '没有找到 pkexec 或 sudo，请用 root 手动执行安装。' };

  try { fs.unlinkSync(tmpKey); } catch (_) {}
  return r;
});

ipcMain.handle('warp:run', async (event, cmd) => {
  const c = String(cmd || '').trim();
  // proxy port 后面允许带数字
  const portMatch = c.match(/^proxy port (\d{1,5})$/);
  const label = portMatch ? 'proxy port' : c;
  if (!WARP_ALLOWED.has(label)) return { ok: false, out: '不允许的命令' };
  const args = portMatch ? ['proxy', 'port', portMatch[1]] : c.split(/\s+/);
  // --accept-tos 是 warp-cli 的全局选项，必须写在子命令前面，
  // 挂在 registration new 后面会被当成未知参数拒掉
  if (c === 'registration new') args.unshift('--accept-tos');

  const log = (t) => {
    if (event && event.sender && !event.sender.isDestroyed()) event.sender.send('install:log', String(t));
  };
  log(`$ warp-cli ${args.join(' ')}\n`);

  return await new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('warp-cli', args, { env: { ...process.env, LC_ALL: 'C.UTF-8' } });
    } catch (err) {
      return resolve({ ok: false, out: String((err && err.message) || err) });
    }
    const push = (buf) => {
      const s = buf.toString();
      out += s;
      log(s);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => resolve({ ok: false, out: out || String(err.message) }));
    child.on('close', (code) => resolve({ ok: code === 0, out: out.trim() || '无输出' }));
  });
});

ipcMain.handle('warp:port', async (_e, port) => {
  const p = Math.max(1, Math.min(65535, Math.floor(Number(port) || 40000)));
  return new Promise((resolve) => {
    execFile('warp-cli', ['proxy', 'port', String(p)], { timeout: 20000 }, (err, stdout, stderr) => {
      const out = String(stdout || '').trim() || String(stderr || '').trim();
      resolve({ ok: !err, out, port: p });
    });
  });
});

ipcMain.handle('warp:version', async () => {
  return new Promise((resolve) => {
    execFile('warp-cli', ['--version'], { timeout: 15000 }, (err, stdout, stderr) => {
      const out = String(stdout || stderr || '').trim();
      resolve({ ok: !err, out: out || '未检测到 warp-cli' });
    });
  });
});

// 一条龙：切 proxy 模式 → 定端口 → 连上。端口留空就用 40000
ipcMain.handle('warp:proxyOn', async (event, port) => {
  const log = (t) => {
    if (event && event.sender && !event.sender.isDestroyed()) event.sender.send('install:log', String(t));
  };
  const p = Math.max(1, Math.min(65535, Math.floor(Number(port) || 40000)));
  const steps = [
    ['mode', 'proxy'],
    ['proxy', 'port', String(p)],
    ['connect']
  ];
  for (const args of steps) {
    log(`$ warp-cli ${args.join(' ')}\n`);
    const ok = await new Promise((resolve) => {
      let buf = '';
      let child;
      try {
        child = spawn('warp-cli', args, { env: { ...process.env, LC_ALL: 'C.UTF-8' } });
      } catch (err) {
        log(String((err && err.message) || err) + '\n');
        return resolve(false);
      }
      const push = (b) => {
        const s = b.toString();
        buf += s;
        log(s.endsWith('\n') ? s : s + '\n');
      };
      child.stdout.on('data', push);
      child.stderr.on('data', push);
      child.on('error', (err) => {
        log(String(err.message) + '\n');
        resolve(false);
      });
      child.on('close', (code) => resolve(code === 0));
    });
    // 只有 connect 失败才真算失败，前两步的「已经是这个值」不算错
    if (!ok && args[0] === 'connect') {
      return { ok: false, port: p, out: '连接失败' };
    }
  }
  log(`✓ 本地代理已开：socks5://127.0.0.1:${p}\n`);
  return { ok: true, port: p, proxy: `socks5://127.0.0.1:${p}` };
});

ipcMain.handle('warp:proxyOff', async (event) => {
  const log = (t) => {
    if (event && event.sender && !event.sender.isDestroyed()) event.sender.send('install:log', String(t));
  };
  log('$ warp-cli disconnect\n');
  return new Promise((resolve) => {
    let buf = '';
    let child;
    try {
      child = spawn('warp-cli', ['disconnect'], { env: { ...process.env, LC_ALL: 'C.UTF-8' } });
    } catch (err) {
      log(String((err && err.message) || err) + '\n');
      return resolve({ ok: false, out: String((err && err.message) || err) });
    }
    const push = (b) => {
      const s = b.toString();
      buf += s;
      log(s.endsWith('\n') ? s : s + '\n');
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => resolve({ ok: false, out: String(err.message) }));
    child.on('close', (code) => {
      log(code === 0 ? '✓ 本地代理已关闭\n' : '✗ 关闭失败\n');
      resolve({ ok: code === 0, out: buf.trim() });
    });
  });
});

/* ---------------- 翻译 ---------------- */

ipcMain.handle('translate:text', async (_e, text, isHtml) => {
  // 本来就是中文的描述不再二次翻译，避免把中文翻成乱七八糟的东西
  if (/[\u4e00-\u9fff]/.test(String(text || ''))) {
    return { ok: true, zh: String(text || ''), engine: 'native' };
  }
  const __cached = translate.cacheGet(String(text || ''));
  if (__cached) return { ok: true, zh: __cached, engine: 'cache' };
  try {
    if (readSettings().autoTranslate !== false) {
      const { translateLocal } = require('./localTranslate');
      const local = await translateLocal(text, app.getPath('userData'));
      if (local) {
        translate.cacheSet(String(text || ''), local);
        return { ok: true, zh: local, engine: 'local' };
      }
    }
  } catch (_) {
    /* 本地引擎还没下好模型或加载失败时，静默退回在线通道 */
  }

  const s = readSettings();
  try {
    const zh = await translate.translateText(String(text || ''), {
      html: Boolean(isHtml)
    });
    return { ok: true, zh };
  } catch (err) {
    return { ok: false, error: err.message || '翻译失败' };
  }
});

/* ---------------- 鏉傞」 ---------------- */

ipcMain.on('clipboard:write', (_e, text) => clipboard.writeText(String(text || '')));
ipcMain.on('shell:open', (_e, url) => {
  if (/^https?:/i.test(String(url))) shell.openExternal(String(url));
});
