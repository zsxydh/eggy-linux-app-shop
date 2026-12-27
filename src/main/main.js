'use strict';

const { app, BrowserWindow, ipcMain, shell, clipboard, protocol, session, Tray, Menu, nativeImage, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { execFile, spawn } = require('node:child_process');
const installer = require('./installer');
const downloader = require('./downloader');
const { IndexStore } = require('./indexStore');
const translate = require('./translate');
const components = require('./components');
const background = require('./background');
const logger = require('./logger');

const DATA_FILE = path.join(__dirname, '..', 'data', 'apps.json');

// 固定用户数据目录：productName 改过之后默认路径会跟着变成中文目录，
// 缓存、设置、图标就全"丢"了。这里钉死在 AppDock，避免中文路径踩坑。
app.setPath('userData', path.join(app.getPath('appData'), 'AppDock'));
const isDev = process.argv.includes('--dev');

// --debug-dl[=info|warn|error|debug]：把引擎的时间戳原始事件、引擎自身日志、
// 以及安装流程每一步都打到终端并落一份 jsonl，用来确认到底卡在哪一步。
const dlDebugArg = process.argv.find((a) => a === '--debug-dl' || a.startsWith('--debug-dl='));
const isDebugDl = Boolean(dlDebugArg) || process.env.APPDOCK_DL_DEBUG === '1';
if (isDebugDl) {
  const rawLv = (dlDebugArg && dlDebugArg.includes('=') ? dlDebugArg.split('=')[1] : '') || '';
  const lv = (rawLv || process.env.APPDOCK_DL_LOG_LEVEL || 'info').toLowerCase();
  process.env.APPDOCK_DL_DEBUG = '1';
  process.env.APPDOCK_DL_LOG_LEVEL = lv;
  // 开一整套应用日志：主进程、渲染进程、子进程、各模块的 console 全收
  const appLogFile = logger.start(path.join(app.getPath('appData'), 'AppDock'));
  console.log(`[debug] 全量日志已开启 · 引擎级别 ${lv}`);
  console.log(`[debug] 日志文件 ${appLogFile}`);
}

// 安装/更新流程的每一步既进界面控制台，调试时也原样打到终端，
// 卡在哪一步（下载、授权、apt、dpkg）一眼能看出来
function pushInstallLog(event, text) {
  const s = String(text);
  if (isDebugDl) {
    for (const line of s.split('\n')) if (line.trim()) console.log('[flow] ' + line);
  }
  if (event && event.sender && !event.sender.isDestroyed()) event.sender.send('install:log', s);
}

// 界面那边要不要转发日志：preload 通过同步消息问一次
ipcMain.on('log:enabled', (e) => {
  e.returnValue = logger.enabled;
});
ipcMain.on('log:renderer', (_e, level, text) => {
  logger.write('renderer', String(level || 'INFO'), [String(text)]);
});

let win = null;
let catalog = null;

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');

const SETTINGS_DEFAULTS = {
  turbo: true,
  downloadConnections: 256,
  downloadSplitKb: 64,
  downloadSparkThreads: 32,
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
    ...(shotMode ? { x: -4000, y: -4000, focusable: false } : {}),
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

  // 界面侧的 console、未捕获异常、渲染进程崩溃都收进同一份日志，
  // 排查时前后台是同一条时间线（异常转发在 preload 里做）
  if (logger.enabled) {
    win.webContents.on('console-message', (...args) => {
      // Electron 33 是 (event, level, message, line, sourceId)，新版把内容塞进对象
      const a = args[1];
      if (a && typeof a === 'object' && 'message' in a) {
        logger.write('renderer', String(a.level || 'info').toUpperCase(), [String(a.message)]);
        return;
      }
      const level = a === 3 ? 'ERROR' : a === 2 ? 'WARN' : 'INFO';
      const msg = String(args[2] || '');
      const src = args[4] ? ` (${path.basename(String(args[4]))}:${args[3]})` : '';
      logger.write('renderer', level, [msg + src]);
    });
  }
  win.webContents.on('render-process-gone', (_e, d) => {
    logger.write('renderer', 'FATAL', [`渲染进程退出：${(d && d.reason) || '未知'} (exitCode=${(d && d.exitCode) ?? '-'})`]);
  });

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
          if (process.argv.includes('--shot-settings')) {
            await win.webContents.executeJavaScript("document.getElementById('btn-source')?.click()");
            await sleep(1200);
            await win.webContents.executeJavaScript(`(() => {
              const el = document.getElementById('comp-tr-state');
              if (el) el.scrollIntoView({ block: 'center' });
            })()`);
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
              document.getElementById('turbo-block')?.scrollIntoView({ block: 'start' });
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
          if (process.argv.includes('--shot-myapps')) {
            // 借用索引里真实存在的包名，冒充「已安装」，只在截图里用，不碰系统
            await win.webContents.executeJavaScript(`(() => {
              const want = ['vlc', 'firefox-esr', 'gimp', 'thunderbird', 'qbittorrent', 'krita', 'obs-studio', 'htop'];
              const hit = [];
              let seed = [];
              for (const a of state.apps) {
                const i = a.install || {};
                const pkg = i.deb || i.apt;
                if (!pkg) continue;
                if (!seed.includes(pkg) && seed.length < 6) seed.push(pkg);
                if (want.includes(pkg) && !hit.includes(pkg)) hit.push(pkg);
              }
              state.installed = { deb: hit.length >= 3 ? hit : seed, appimage: [] };
              state.cat = 'myapps';
              renderCats();
              renderGrid();
              return state.installed.deb.join(',');
            })()`).then((s) => console.log('myapps fake installed:', s));
            await sleep(600);
          }
          if (process.argv.includes('--shot-submit')) {
            await win.webContents.executeJavaScript(`(() => {
              const q = document.getElementById('search');
              if (q) { q.value = 'zzzz-no-such-app'; state.q = q.value; }
              renderGrid();
              const el = document.querySelector('.submit-card');
              if (el) el.scrollIntoView({ block: 'center' });
            })()`);
            await sleep(400);
          }
          if (process.argv.includes('--shot-xz')) {
            // fake a tar.xz item to eyeball the detail sheet + installed state
            await win.webContents.executeJavaScript(`(() => {
              const fake = {
                id: 'fake-xz', name: 'Ghost Downloader', pkg: 'Ghost-Downloader',
                version: '4.7.1', size: 118000000, cats: ['dev'], tags: ['tar.xz'],
                desc: '多线程下载器，官方只发 tar.xz 和 AppImage，没有 deb 包。',
                homepage: 'https://github.com/XiaoYouChR/Ghost-Downloader-3',
                license: 'GPL-3.0',
                install: { xz: 'https://example.com/gh.tar.xz', xzPkg: 'Ghost-Downloader' }
              };
              const done = process_argv_flag;
              if (done) state.installed.xz = ['Ghost-Downloader'];
              openDrawer(fake);
              return methodsOf(fake).join(',');
            })()`.replace('process_argv_flag', process.argv.includes('--shot-installed') ? 'true' : 'false'))
              .then((s) => console.log('xz fake methods:', s));
            await sleep(700);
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
  // 光看「装过」不够：老版本铺的目录里只有 python 源码，没有原生二进制。
  // 只要当前不是原生模式就从包里重铺一遍（deb 内已带 eggy-dl），用户机器不需要 python3。
  if (!minfo.available || minfo.mode !== 'native') {
    try {
      const after = downloader.install(app.getPath('userData'));
      console.log('[appdock] 已自动释放下载引擎：' + (after.available ? (after.mode === 'native' ? '原生就绪' : '就绪（python 模式）') : after.reason));
    } catch (err) {
      console.error('[appdock] 自动释放下载引擎失败：' + String((err && err.message) || err));
    }
  }
  const ready = downloader.moduleStatus();
  console.log('[appdock] 下载引擎：' + (ready.available ? (ready.mode === 'native' ? '原生，上限 ' : 'python，上限 ') + ready.cap : '未就绪（' + ready.reason + '）'));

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
    applyApps: (ids) =>
        installer.updatePackages(ids, () => {}, catalog ? catalog.list() : [], {
          connections: downloadConnections(),
          splitKb: downloadSplitKb(),
      sparkThreads: downloadSparkThreads()
        }),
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
    pushInstallLog(event, text);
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
    mode: info.mode,
    cap: info.cap,
    python: info.python,
    script: info.script,
    reason: info.reason,
    deps: info.deps,
    lastEngine: process.env.APPDOCK_LAST_ENGINE || ''
  };
});

// 装模块 = 释放随包引擎（deb 内已带原生二进制，纯解压，不需要 python/pip），
// 随包缺了才去 Release 拉 zip，全程不需要用户挑文件
ipcMain.handle('module:install', async (event) => {
  const log = (text) => {
    pushInstallLog(event, text);
  };
  try {
    const info = await downloader.autoInstall(app.getPath('userData'), { onLog: log });
    if (info.available) log('✓ 下载引擎就绪，最高 ' + info.cap + ' 连接\n');
    else log('✗ 引擎仍不可用：' + info.reason + '\n');
    return {
      available: info.available,
      installed: info.installed,
      mode: info.mode,
      cap: info.cap,
      python: info.python,
      script: info.script,
      reason: info.reason
    };
  } catch (err) {
    const msg = String((err && err.message) || err);
    log('✗ ' + msg + '\n');
    return { available: false, installed: false, cap: 0, reason: msg };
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
    pushInstallLog(event, text);
  };
  try {
    const result = await installer.install(item, {
      log,
      connections: downloadConnections(),
      splitKb: downloadSplitKb(),
      sparkThreads: downloadSparkThreads()
    });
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
    pushInstallLog(event, text);
  };
  try {
    return await installer.updatePackages(ids, log, catalog.list(), {
        connections: downloadConnections(),
        splitKb: downloadSplitKb(),
      sparkThreads: downloadSparkThreads()
      });
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('app:launch', async (event, item) => {
  const log = (text) => {
    pushInstallLog(event, text);
  };
  try {
    return await installer.launch(item, { log });
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('sys:uninstall', async (event, item) => {
  const log = (text) => {
    pushInstallLog(event, text);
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
  const top = downloader.cap();
  if (!top) return 0;
  const want = Math.floor(Number(s.downloadConnections) || 0) || 128;
  return Math.max(1, Math.min(top, want));
}

// 分片阈值：剩余区间超过这个大小才允许再切一刀，上游下限 64KB
function downloadSplitKb() {
  const s = readSettings();
  return Math.max(64, Math.floor(Number(s.downloadSplitKb) || 0) || 64);
}

// 星火 CDN 单独的上限，和全局线程数分开配，方便单独试这个源
function downloadSparkThreads() {
  const s = readSettings();
  if (!s.turbo) return 0;
  const top = downloader.cap() || 1;
  const want = Math.floor(Number(s.downloadSparkThreads) || 0) || 32;
  return Math.max(1, Math.min(top, want));
}

ipcMain.handle('update:check', async () => checkSelfUpdate());

// 下载新版 deb 并交给系统安装器，走的是和装应用同一条链路
ipcMain.handle('update:install', async (event, url) => {
  const log = (text) => {
    pushInstallLog(event, text);
  };
  try {
    const target = String(url || '');
    if (!/^https:\/\//i.test(target)) return { ok: false, error: '无效的更新地址' };
    // 顺序固定：先授权 → 再下载 → 再安装 → 装好才重启。
    // 授权放在下载前面，用户点完就弹出窗口，不会等一百多兆下完才出现。
    const auth = await installer.ensureAuth(log);
    if (!auth.ok) {
      if (!event.sender.isDestroyed()) event.sender.send('install:done', auth);
      return auth;
    }
    const r = await installer.installDeb(
      { name: 'eggy 应用商店', install: { deb: 'appdock-update', url: target } },
      log,
      downloadConnections(),
      null,
      downloadSplitKb()
    );
    if (r && r.ok) {
      if (!event.sender.isDestroyed()) event.sender.send('install:done', r);
      // 新包已经落到系统里，直接重启拉起来，省得用户自己关开
      app.relaunch();
      setTimeout(() => app.exit(0), 800);
    } else if (!event.sender.isDestroyed()) {
      event.sender.send('install:done', r || { ok: false, error: '更新失败' });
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
  'mode proxy',
  'proxy port',
  'tunnel stats',
  'certs'
]);

ipcMain.handle('warp:install', async (event) => {
  if (process.platform !== 'linux') {
    return { ok: false, out: 'Cloudflare WARP 只能在 Linux 上安装，当前系统是 ' + process.platform + '。' };
  }
  const log = (t) => {
    pushInstallLog(event, t);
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

// Cloudflare WARP 的 CLI：Windows 装在 Program Files，Linux 在 PATH 里
function warpBin() {
  if (process.platform === 'win32') {
    const p = path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Cloudflare', 'Cloudflare WARP', 'warp-cli.exe');
    if (fs.existsSync(p)) return p;
  }
  return 'warp-cli';
}

function warpInstalled() {
  const bin = warpBin();
  if (bin === 'warp-cli') return true; // 交给 spawn 自己报 ENOENT
  return fs.existsSync(bin);
}

/**
 * 统一跑 warp-cli。
 * --accept-tos 是全局选项，必须顶在子命令前面；只读命令也带上没有副作用。
 */
function warpExec(args, opts = {}) {
  const { log, accept = true, timeout = 60000 } = opts;
  const finalArgs = accept ? ['--accept-tos', ...args] : args;
  if (log) log('$ warp-cli ' + finalArgs.join(' ') + '\n');
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(warpBin(), finalArgs, { env: { ...process.env, LC_ALL: 'C.UTF-8' }, windowsHide: true });
    } catch (err) {
      resolve({ ok: false, out: String((err && err.message) || err) });
      return;
    }
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const push = (buf) => {
      const s = buf.toString();
      out += s;
      if (log) log(s.endsWith('\n') ? s : s + '\n');
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => finish({ ok: false, out: String(err.message) }));
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (_) {}
    }, timeout);
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({ ok: code === 0, out: out.trim() });
    });
  });
}

// warp-cli 2026.9.4083.0 → 2026.9.4083.0
function parseWarpVersion(out) {
  const s = String(out || '');
  const m = s.match(/warp-cli\s+v?(\d[\w.\-]*)/i) || s.match(/(\d+\.\d+\.\d+[\w.\-]*)/);
  return m ? m[1] : '';
}

ipcMain.handle('warp:detect', async () => {
  if (!warpInstalled()) {
    return { ok: false, installed: false, path: warpBin(), version: '', raw: '未检测到 warp-cli' };
  }
  const r = await warpExec(['--version'], { accept: false, timeout: 20000 });
  const version = parseWarpVersion(r.out);
  return {
    ok: Boolean(version),
    installed: true,
    path: warpBin(),
    version,
    raw: r.out
  };
});

ipcMain.handle('warp:version', async () => {
  const r = await warpExec(['--version'], { accept: false, timeout: 20000 });
  return { ok: Boolean(parseWarpVersion(r.out)), version: parseWarpVersion(r.out), raw: r.out };
});

ipcMain.handle('warp:run', async (event, cmd) => {
  const c = String(cmd || '').trim();
  const portMatch = c.match(/^proxy port (\d{1,5})$/);
  const label = portMatch ? 'proxy port' : c;
  if (!WARP_ALLOWED.has(label)) return { ok: false, out: '不允许的命令' };
  const args = portMatch ? ['proxy', 'port', portMatch[1]] : c.split(/\s+/);
  const log = (t) => {
    pushInstallLog(event, t);
  };
  return warpExec(args, { log });
});

// 状态只回一句话，不把原文甩给用户
ipcMain.handle('warp:status', async (event) => {
  const log = (t) => {
    pushInstallLog(event, t);
  };
  const r = await warpExec(['status'], { log });
  const text = String(r.out || '');
  const connected = /status update:\s*connected/i.test(text) && !/disconnect/i.test(text);
  if (/unable to connect|failed|error/i.test(text) && !/status update/i.test(text)) {
    return { ok: false, connected: false, text: text || '查询失败' };
  }
  return { ok: r.ok, connected, text: text || '无输出' };
});

// 注册设备：成功就报账号类型，失败交给上层统一提示
ipcMain.handle('warp:register', async (event) => {
  const log = (t) => {
    pushInstallLog(event, t);
  };
  const r = await warpExec(['registration', 'new'], { log, timeout: 120000 });
  const text = String(r.out || '');
  const ok = r.ok || /success|already registered|account/i.test(text);
  let account = '';
  if (ok) {
    const info = await warpExec(['registration', 'show'], { log });
    const m = String(info.out || '').match(/account type:\s*(\S+)/i);
    if (m) account = m[1];
  }
  return { ok, account, text };
});

// 一条龙开本地代理。只用 mode proxy，绝不碰 mode warp（那是全局，会把整台机器的流量都卷进去）
ipcMain.handle('warp:proxyOn', async (event, port) => {
  const log = (t) => {
    pushInstallLog(event, t);
  };
  const p = Math.max(1, Math.min(65535, Math.floor(Number(port) || 40000)));
  const mode = await warpExec(['mode', 'proxy'], { log });
  if (!mode.ok && !/success|already/i.test(mode.out)) {
    return { ok: false, port: p, out: mode.out || '切换 proxy 模式失败' };
  }
  const setPort = await warpExec(['proxy', 'port', String(p)], { log });
  if (!setPort.ok && !/success|already/i.test(setPort.out)) {
    return { ok: false, port: p, out: setPort.out || '设置代理端口失败' };
  }
  const conn = await warpExec(['connect'], { log });
  if (!conn.ok && !/success|already|connected/i.test(conn.out)) {
    return { ok: false, port: p, out: conn.out || '连接失败' };
  }
  log(`✓ 本地代理已开：socks5://127.0.0.1:${p}\n`);
  return { ok: true, port: p, proxy: `socks5://127.0.0.1:${p}` };
});

ipcMain.handle('warp:proxyOff', async (event) => {
  const log = (t) => {
    pushInstallLog(event, t);
  };
  const r = await warpExec(['disconnect'], { log });
  const ok = r.ok || /success|already|disconnected/i.test(r.out);
  log(ok ? '✓ 本地代理已关闭\n' : '✗ 关闭失败\n');
  return { ok, out: r.out };
});

/* ---------------- 可选组件（本地翻译等） ---------------- */

ipcMain.handle('component:status', async () => {
  try {
    return { ok: true, list: components.statusAll() };
  } catch (err) {
    return { ok: false, list: [], error: String((err && err.message) || err) };
  }
});

ipcMain.handle('component:install', async (event, id) => {
  const log = (text) => {
    pushInstallLog(event, text);
  };
  let last = 0;
  const onProgress = (p) => {
    if (!p || event.sender.isDestroyed()) return;
    const now = Date.now();
    if (now - last < 200) return;
    last = now;
    event.sender.send('comp:progress', {
      id: String(id),
      got: p.got || 0,
      total: p.total || 0,
      speed: p.speed || 0
    });
  };
  try {
    const st = await components.install(String(id), {
      onLog: log,
      onProgress,
      connections: downloadConnections(),
      splitKb: downloadSplitKb(),
      sparkThreads: downloadSparkThreads()
    });
    return { ok: st.ready, item: st };
  } catch (err) {
    const msg = String((err && err.message) || err);
    log('✗ ' + msg + '\n');
    return { ok: false, item: components.status(String(id)), error: msg };
  }
});

ipcMain.handle('component:remove', async (_e, id) => {
  try {
    return { ok: true, item: components.remove(String(id)) };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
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
      const local = await translateLocal(text);
      if (local) {
        translate.cacheSet(String(text || ''), local);
        return { ok: true, zh: local, engine: 'local' };
      }
    }
  } catch (_) {
    /* 组件没装或加载失败时，静默退回在线通道 */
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
