'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const fetcher = require('./fetcher');

const isLinux = process.platform === 'linux';
let activeChild = null;

/* ---------------- 命令执行 ---------------- */

function sh(cmd, args, onLog) {
  return new Promise((resolve) => {
    if (onLog) onLog(`$ ${cmd} ${args.join(' ')}\n`);
    let child;
    try {
      child = spawn(cmd, args, {
        env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive', LC_ALL: 'C.UTF-8' }
      });
    } catch (err) {
      resolve({ code: -1, out: '', err: String(err.message) });
      return;
    }
    activeChild = child;
    let out = '';
    const push = (buf) => {
      const s = buf.toString();
      out += s;
      if (onLog) onLog(s);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => {
      activeChild = null;
      resolve({ code: -1, out, err: String(err.message) });
    });
    child.on('close', (code) => {
      activeChild = null;
      resolve({ code, out, err: '' });
    });
  });
}

/* ---------------- 环境探测 ---------------- */

async function detectTools() {
  if (!isLinux) {
    return { linux: false, flatpak: false, apt: false, snap: false, pkexec: false };
  }
  const has = async (bin) => (await sh('which', [bin])).code === 0;
  const [flatpak, apt, snap, pkexec] = await Promise.all([
    has('flatpak'),
    has('apt-get'),
    has('snap'),
    has('pkexec')
  ]);
  return { linux: true, flatpak, apt, snap, pkexec };
}

function listAppImages() {
  const dirs = [
    path.join(os.homedir(), 'Applications'),
    path.join(os.homedir(), '.local', 'bin')
  ];
  const found = [];
  for (const dir of dirs) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name.toLowerCase().endsWith('.appimage')) found.push(name);
      }
    } catch (_) {
      /* 目录不存在，忽略 */
    }
  }
  return found;
}

async function probe() {
  if (!isLinux) return { linux: false, flatpak: [], deb: [], appimage: [] };
  const [fp, dpkg] = await Promise.all([
    sh('flatpak', ['list', '--app', '--columns=application']),
    sh('dpkg-query', ['-W', '-f=${Package}\n'])
  ]);
  const lines = (text) =>
    text
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
  return {
    linux: true,
    flatpak: fp.code === 0 ? lines(fp.out) : [],
    deb: dpkg.code === 0 ? lines(dpkg.out) : [],
    appimage: listAppImages()
  };
}

/* ---------------- 下载（含重定向跟随与进度） ---------------- */

function download(url, dest, onLog, onProgress, depth = 0) {
  return new Promise((resolve, reject) => {
    if (depth > 8) return reject(new Error('重定向次数过多'));
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'AppDock/0.1' } }, (res) => {
      const { statusCode, headers } = res;
      if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
        res.resume();
        const next = new URL(headers.location, url).toString();
        resolve(download(next, dest, onLog, onProgress, depth + 1));
        return;
      }
      if (statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${statusCode}`));
        return;
      }
      const total = Number(headers['content-length'] || 0);
      let received = 0;
      let lastTick = 0;
      const file = fs.createWriteStream(dest);
      res.on('data', (chunk) => {
        received += chunk.length;
        const now = Date.now();
        if (now - lastTick > 220) {
          lastTick = now;
          const pct = total ? Math.floor((received / total) * 100) : null;
          if (onProgress) onProgress(pct, received, total);
        }
      });
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve({ bytes: received })));
      file.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(60000, () => {
      req.destroy(new Error('连接超时'));
    });
  });
}

/* ---------------- 安装 ---------------- */

function safeName(s) {
  return String(s).replace(/[^\w.\-]+/g, '-');
}

function writeDesktopEntry(name, execPath, iconPath) {
  const dir = path.join(os.homedir(), '.local', 'share', 'applications');
  fs.mkdirSync(dir, { recursive: true });
  const entry = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${name}`,
    `Exec=${execPath}`,
    iconPath ? `Icon=${iconPath}` : 'Icon=application-x-executable',
    'Terminal=false',
    'Categories=Utility;',
    ''
  ].join('\n');
  const target = path.join(dir, `appdock-${safeName(name)}.desktop`);
  fs.writeFileSync(target, entry, { mode: 0o755 });
  return target;
}

async function installFlatpak(id, log) {
  log('› 准备 Flathub 软件源\n');
  await sh(
    'flatpak',
    ['remote-add', '--user', '--if-not-exists', 'flathub', 'https://flathub.org/repo/flathub.flatpakrepo'],
    log
  );
  log(`\n› 开始安装 ${id}\n`);
  const res = await sh('flatpak', ['install', '-y', '--user', 'flathub', id], log);
  if (res.code === 0) return { ok: true, method: 'flatpak', target: id };
  return {
    ok: false,
    method: 'flatpak',
    error: `flatpak 退出码 ${res.code}`,
    hint: '若提示找不到命令，请先安装 flatpak；若提示没有软件源，请检查网络能否访问 flathub.org。'
  };
}

async function installApt(pkg, log) {
  const tools = await detectTools();
  if (!tools.pkexec) {
    return {
      ok: false,
      method: 'apt',
      error: '缺少 pkexec（polkit），无法弹出提权窗口',
      hint: `请改用终端执行：sudo apt install ${pkg}`
    };
  }
  log(`› 通过 apt 安装 ${pkg}（会弹出授权窗口）\n`);
  const res = await sh('pkexec', ['apt-get', 'install', '-y', pkg], log);
  if (res.code === 0) return { ok: true, method: 'apt', target: pkg };
  return { ok: false, method: 'apt', error: `apt 退出码 ${res.code}`, hint: `可尝试手动执行 sudo apt install ${pkg}` };
}

async function installAppImage(item, log, connections = 0, signal) {
  const appDir = path.join(os.homedir(), 'Applications');
  fs.mkdirSync(appDir, { recursive: true });
  const fileName = `${safeName(item.name)}.AppImage`;
  const dest = path.join(appDir, fileName);

  log(`› 下载到 ${dest}\n`);

  let lastLog = 0;
  const { bytes, parts, seconds } = await fetcher.download(item.install.appimage, dest, {
    connections,
    signal,
    onProgress: (p) => {
      if (p.done) return;
      const now = Date.now();
      if (now - lastLog < 2000 && !p.total) return;
      lastLog = now;
      const pct = p.total ? `${Math.floor((p.got / p.total) * 100)}%` : '';
      const mb = `${(p.got / 1048576).toFixed(1)}${p.total ? `/${(p.total / 1048576).toFixed(1)}` : ''} MB`;
      log(`   ${pct} ${mb}  ${p.speed.toFixed(2)} MB/s  ${p.parts} 连接\n`);
    }
  });

  log(`✓ 下载完成 ${(bytes / 1048576).toFixed(1)} MB，${parts} 连接，${seconds.toFixed(1)} 秒，均速 ${(bytes / 1048576 / seconds).toFixed(2)} MB/s\n`);
  fs.chmodSync(dest, 0o755);

  if (item.install.appimageDesktop) {
    writeDesktopEntry(item.name, dest, null);
    log('› 已创建启动器\n');
  }
  return { ok: true, method: 'appimage', target: dest, bytes };
}

async function installDeb(item, log, connections = 0, signal) {
  const plan = item.install || {};
  const url = plan.url;
  const pkg = plan.deb;
  if (!url) return { ok: false, method: 'deb', error: '缺少下载地址' };

  const tools = await detectTools();
  if (!tools.pkexec) {
    return {
      ok: false,
      method: 'deb',
      error: '缺少 pkexec（polkit），无法弹出提权窗口',
      hint: '请到终端手动执行：sudo apt install ./<文件名>.deb'
    };
  }

  const tmpDir = path.join(os.tmpdir(), 'appdock-deb');
  fs.mkdirSync(tmpDir, { recursive: true });
  const safe = String(pkg || item.name || 'package').replace(/[^\w.-]/g, '_');
  const dest = path.join(tmpDir, `${safe}.deb`);

  log(`› 下载安装包 ${safe}.deb\n`);

  let lastLog = 0;
  const { bytes, parts, seconds } = await fetcher.download(url, dest, {
    connections,
    signal,
    onProgress: (p) => {
      if (p.done) return;
      const now = Date.now();
      if (now - lastLog < 1500 && !p.total) return;
      lastLog = now;
      const pct = p.total ? `${Math.floor((p.got / p.total) * 100)}%` : '';
      const mb = `${(p.got / 1048576).toFixed(1)}${p.total ? `/${(p.total / 1048576).toFixed(1)}` : ''} MB`;
      log(`   ${pct} ${mb}  ${p.speed.toFixed(2)} MB/s  ${p.parts} 连接\n`);
    }
  });

  log(`✓ 下载完成 ${(bytes / 1048576).toFixed(1)} MB，${parts} 连接，${seconds.toFixed(1)} 秒，均速 ${(bytes / 1048576 / Math.max(0.1, seconds)).toFixed(2)} MB/s\n`);
  // 先看包里声明的依赖，能提前告诉用户这包装不装得了
  let depends = '';
  try {
    const meta = await sh('dpkg-deb', ['-I', dest], () => {});
    const m = String(meta.out || '').match(/Depends:\s*(.+)/i);
    if (m) depends = m[1].trim();
  } catch (_) {}

  log('› 安装中，会弹出授权窗口\n');

  // apt 能顺带解决依赖，失败再退回 dpkg
  let res = await sh('pkexec', ['apt-get', 'install', '-y', dest], log);
  if (res.code !== 0) {
    log('› apt 未成功，改用 dpkg 直接安装\n');
    res = await sh('pkexec', ['dpkg', '-i', dest], log);
  }
  if (res.code !== 0) {
    log('› 尝试补齐依赖后重试\n');
    await sh('pkexec', ['apt-get', 'install', '-f', '-y'], log);
    res = await sh('pkexec', ['dpkg', '-i', dest], log);
  }

  try {
    fs.unlinkSync(dest);
  } catch (_) {}

  if (res.code === 0) return { ok: true, method: 'deb', target: pkg, bytes };

  // 从输出里挑出真正的错误行，别让用户对着一屏乱码猜
  const tail = String(res.out || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /依赖|dependency|Depends|错误|error|E:|无法|冲突|conflict|not going to be installed|held/i.test(l))
    .slice(-3)
    .join(' / ');

  return {
    ok: false,
    method: 'deb',
    error: `安装退出码 ${res.code}${tail ? '：' + tail : ''}`,
    hint: depends
      ? `这个包的依赖是「${depends}」。星火里不少包是给 deepin / UOS 打的，Debian 或 Ubuntu 上缺 deepin 专有组件，装不进去是包本身的问题，不是下载出错。`
      : '可能是缺少依赖或被系统策略拦截，可手动执行 sudo apt install -f 修依赖。'
  };
}

async function install(item, { log = () => {}, connections = 0, signal = null } = {}) {
  const plan = (item && item.install) || {};

  if (!isLinux) {
    log('当前运行环境不是 Linux，安装动作无法执行。\n');
    return {
      ok: false,
      error: '当前系统不是 Linux',
      hint: '该应用需要在 Linux 桌面上运行安装动作；本机可用于预览界面。'
    };
  }

  if (plan.deb && plan.url) return installDeb(item, log, connections, signal);
  if (plan.flatpak) return installFlatpak(plan.flatpak, log);
  if (plan.apt) return installApt(plan.apt, log);
  if (plan.appimage) return installAppImage(item, log, connections, signal);
  if (plan.snap) {
    log(`› 通过 snap 安装 ${plan.snap}\n`);
    const res = await sh('pkexec', ['snap', 'install', plan.snap], log);
    return res.code === 0
      ? { ok: true, method: 'snap', target: plan.snap }
      : { ok: false, method: 'snap', error: `snap 退出码 ${res.code}` };
  }

  log('没有可用的自动安装方式，请前往官网下载。\n');
  return { ok: false, error: '无自动安装方式', hint: '可通过官网手动下载安装包。' };
}

async function installedDebVersions() {
  const res = await sh('dpkg-query', ['-W', '-f=${Package}\t${Version}\n'], () => {});
  const map = new Map();
  if (res.code !== 0) return map;
  for (const line of String(res.out || '').split(/\r?\n/)) {
    const [p, v] = line.split('\t');
    if (p && v) map.set(p.trim(), v.trim());
  }
  return map;
}

// 索引里每个条目的版本 vs 系统里 dpkg 实际装的版本
async function listUpdates(catalog = []) {
  if (!isLinux) return { ok: false, updates: [], error: '当前系统不是 Linux' };
  try {
    const inst = await installedDebVersions();
    if (!inst.size) return { ok: true, updates: [] };
    const updates = [];
    for (const app of Array.isArray(catalog) ? catalog : []) {
      const pkg = app.pkg || (app.install && app.install.deb);
      if (!pkg || !inst.has(pkg)) continue;
      const cur = inst.get(pkg);
      const next = String(app.version || '').trim();
      if (!next || next === cur) continue;
      const cmp = await sh('dpkg', ['--compare-versions', cur, 'lt', next], () => {});
      if (cmp.code === 0) {
        updates.push({ id: app.id, pkg, name: app.name || app.cn || pkg, from: cur, version: next });
      }
    }
    return { ok: true, updates };
  } catch (e) {
    return { ok: false, updates: [], error: String((e && e.message) || e) };
  }
}

async function updatePackages(ids, log = () => {}, catalog = []) {
  if (!isLinux) return { ok: false, error: '当前系统不是 Linux' };
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
  if (!list.length) return { ok: true, updated: [] };
  const pool = Array.isArray(catalog) ? catalog : [];
  const updated = [];
  const failed = [];
  for (const id of list) {
    const app = pool.find((a) => a.id === id || a.pkg === id);
    if (!app) {
      failed.push(id);
      continue;
    }
    log(`› 更新 ${app.name || app.id}\n`);
    const res = await install(app, { log });
    if (res && res.ok) updated.push(id);
    else failed.push(id);
  }
  return failed.length
    ? { ok: false, updated, failed, error: `${failed.length} 个更新失败` }
    : { ok: true, updated };
}

async function uninstall(item, { log = () => {} } = {}) {
  const plan = (item && item.install) || {};
  if (!isLinux) {
    log('当前运行环境不是 Linux，卸载动作无法执行。\n');
    return { ok: false, error: '当前系统不是 Linux', hint: '该应用需要在 Linux 桌面上卸载。' };
  }
  if (plan.flatpak) {
    log(`› 卸载 ${plan.flatpak}\n`);
    let res = await sh('flatpak', ['uninstall', '-y', '--user', plan.flatpak], log);
    if (res.code !== 0) res = await sh('flatpak', ['uninstall', '-y', plan.flatpak], log);
    return res.code === 0
      ? { ok: true, method: 'flatpak', target: plan.flatpak }
      : { ok: false, method: 'flatpak', error: `flatpak 退出码 ${res.code}` };
  }
  if (plan.deb) {
    log(`› 卸载 ${plan.deb}\n`);
    const res = await sh('pkexec', ['apt-get', 'remove', '-y', plan.deb], log);
    return res.code === 0
      ? { ok: true, method: 'deb', target: plan.deb }
      : { ok: false, method: 'deb', error: `apt-get 退出码 ${res.code}` };
  }
  if (plan.apt) {
    log(`› 卸载 ${plan.apt}\n`);
    const res = await sh('pkexec', ['apt-get', 'remove', '-y', plan.apt], log);
    return res.code === 0
      ? { ok: true, method: 'apt', target: plan.apt }
      : { ok: false, method: 'apt', error: `apt-get 退出码 ${res.code}` };
  }
  if (plan.snap) {
    log(`› 卸载 ${plan.snap}\n`);
    const res = await sh('pkexec', ['snap', 'remove', plan.snap], log);
    return res.code === 0
      ? { ok: true, method: 'snap', target: plan.snap }
      : { ok: false, method: 'snap', error: `snap 退出码 ${res.code}` };
  }
  return { ok: false, error: '没有可用的卸载方式' };
}

function cancel() {
  if (activeChild) {
    try {
      activeChild.kill('SIGTERM');
    } catch (_) {
      /* 已结束 */
    }
    activeChild = null;
    return true;
  }
  return false;
}

/* ---------------- Flathub 源切换 ---------------- */

async function listRemotes() {
  if (!isLinux) return { linux: false, user: [], system: [] };
  const parse = (text) =>
    text
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((line) => {
        const [name, ...rest] = line.split(/\s+/);
        return { name, url: rest.join(' ') };
      });
  const [user, system] = await Promise.all([
    sh('flatpak', ['remotes', '--user', '--columns=name,url']),
    sh('flatpak', ['remotes', '--system', '--columns=name,url'])
  ]);
  return {
    linux: true,
    user: user.code === 0 ? parse(user.out) : [],
    system: system.code === 0 ? parse(system.out) : []
  };
}

async function setRemoteUrl(url, log = () => {}) {
  if (!isLinux) {
    return { ok: false, error: '仅 Linux 可用', hint: '切换源要在 Linux 桌面上执行。' };
  }
  if (!/^https?:\/\//i.test(String(url || ''))) {
    return { ok: false, error: '地址不合法' };
  }

  const current = await listRemotes();
  const exists = current.user.some((r) => r.name === 'flathub');

  log(`› 目标源：${url}\n`);
  const res = exists
    ? await sh('flatpak', ['remote-modify', '--user', '--url', url, 'flathub'], log)
    : await sh('flatpak', ['remote-add', '--user', '--if-not-exists', 'flathub', url], log);

  if (res.code === 0) {
    log('✓ 已切换，下次安装会走这个源\n');
    return { ok: true, url };
  }
  return { ok: false, error: `flatpak 退出码 ${res.code}`, hint: '可能需要先安装 flatpak，或检查地址是否可访问。' };
}

/* 拉固定字节数测真实带宽：延迟好看但下载龟速的源会在这里露馅。
   用 fetch 是为了自动跟随 302 —— 上交大就是 302 回官方，不跟随会测出 0。
   并发开 8：flatpak 用的 ostree 默认就是 8 条并发连接，测出来的数才是装软件时的真实体感。 */
async function probeSpeed(url, bytes = 2097152, conns = 8) {
  const started = Date.now();
  const part = Math.ceil(bytes / conns);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 45000);
  let got = 0;

  try {
    await Promise.all(
      Array.from({ length: conns }, async (_, i) => {
        const start = i * part;
        const res = await fetch(url, {
          headers: { Range: `bytes=${start}-${start + part - 1}` },
          signal: ctrl.signal
        });
        if (res.status !== 200 && res.status !== 206) {
          res.body?.cancel?.();
          return;
        }
        const buf = await res.arrayBuffer();
        got += buf.byteLength;
      })
    );
    clearTimeout(timer);
    const ms = Math.max(1, Date.now() - started);
    return { mbps: got / 1048576 / (ms / 1000), got, ms };
  } catch (_) {
    clearTimeout(timer);
    const ms = Math.max(1, Date.now() - started);
    return { mbps: got / 1048576 / (ms / 1000), got, ms };
  }
}

async function probeRepo(url) {
  const base = String(url).replace(/\/+$/, '');
  const started = Date.now();
  let status = 0;
  let latency = 0;

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(`${base}/config`, { signal: ctrl.signal });
    clearTimeout(timer);
    const text = await res.text();
    status = res.status;
    latency = Date.now() - started;
    const valid = res.ok && /\[core\]/.test(text) && /repo_version/.test(text);
    if (!valid) return { ok: false, status, ms: latency, url };
  } catch (err) {
    return { ok: false, error: String(err && err.message), ms: Date.now() - started, url };
  }

  const speed = await probeSpeed(`${base}/summary`, 1048576);
  return {
    ok: true,
    status,
    ms: latency,
    mbps: Number(speed.mbps.toFixed(2)),
    testMs: speed.ms,
    got: speed.got,
    url
  };
}

module.exports = { probe, detectTools, install, uninstall, listUpdates, updatePackages, cancel, listRemotes, setRemoteUrl, probeRepo };
