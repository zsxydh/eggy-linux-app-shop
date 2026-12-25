'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const downloader = require('./downloader');
const logger = require('./logger');

const isLinux = process.platform === 'linux';
let activeChild = null;

/* ---------------- 命令执行 ---------------- */

function sh(cmd, args, onLog, timeoutMs = 0) {
  return new Promise((resolve) => {
    const cmdline = `$ ${cmd} ${args.join(' ')}`;
    logger.write('sys', 'CMD', [cmdline]);
    if (onLog) onLog(cmdline + '\n');
    let child;
    try {
      child = spawn(cmd, args, {
        env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive', LC_ALL: 'C.UTF-8' }
      });
    } catch (err) {
      logger.write('sys', 'ERROR', [`起不来：${cmdline} · ${err.message}`]);
      resolve({ code: -1, out: '', err: String(err.message) });
      return;
    }
    activeChild = child;
    let out = '';
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      activeChild = null;
      logger.write('sys', r.code === 0 ? 'DONE' : 'FAIL', [`退出码 ${r.code} · ${cmdline}`]);
      resolve(r);
    };
    // 提权类命令会一直等授权窗口：没人点就永远不返回，界面看着就是"卡在 99%"
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            const msg = `\n[超时] ${Math.round(timeoutMs / 1000)} 秒没有返回，已中止\n`;
            logger.write('sys', 'FAIL', [`超时 ${Math.round(timeoutMs / 1000)}s · ${cmdline}`]);
            if (onLog) onLog(msg);
            try {
              child.kill('SIGTERM');
            } catch (_) {}
            finish({ code: -2, out: out + msg, err: 'timeout' });
          }, timeoutMs)
        : null;
    // 命令输出按行记，但总量封顶：像 dpkg-query 一次吐十二万行，全灌进日志就没法看了
    let loggedBytes = 0;
    const LOG_CAP = 6000;
    const push = (buf) => {
      const s = buf.toString();
      out += s;
      if (loggedBytes < LOG_CAP) {
        loggedBytes += s.length;
        for (const line of s.split(/\r?\n/)) {
          if (!line.trim()) continue;
          logger.write('sys', 'OUT', [line.length > 400 ? line.slice(0, 400) + ' …' : line]);
        }
        if (loggedBytes >= LOG_CAP) {
          logger.write('sys', 'OUT', ['…输出过长，之后的内容不再记进文件（界面里照常显示）']);
        }
      }
      if (onLog) onLog(s);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => finish({ code: -1, out, err: String(err.message) }));
    child.on('close', (code) => finish({ code, out, err: '' }));
  });
}

/* ---------------- 环境探测 ---------------- */

async function detectTools() {
  if (!isLinux) {
    return { linux: false, apt: false, snap: false, pkexec: false };
  }
  const has = async (bin) => (await sh('which', [bin])).code === 0;
  const [apt, snap, pkexec] = await Promise.all([has('apt-get'), has('snap'), has('pkexec')]);
  return { linux: true, apt, snap, pkexec };
}

/* ---------------- 提权 ---------------- */

// 更新流程先要一次授权再开始下载：等一百多兆下完才弹窗，用户只会以为卡死了
async function ensureAuth(log = () => {}) {
  if (!isLinux) return { ok: false, error: '仅 Linux 可用' };
  const tools = await detectTools();
  if (!tools.pkexec) {
    return {
      ok: false,
      error: '缺少 pkexec（polkit）',
      hint: '请到终端手动执行：sudo apt install ./<文件名>.deb'
    };
  }
  log('› 先请求系统授权，会弹出授权窗口\n');
  const r = await sh('pkexec', ['true'], log, 60000);
  if (r.code !== 0) return { ok: false, error: '未取得授权，更新已取消' };
  return { ok: true };
}

/* ---------------- 依赖自检 ---------------- */

const BIN_TO_PKG = {
  gpg: 'gnupg',
  lsb_release: 'lsb-release',
  'apt-get': 'apt',
  pkexec: 'policykit-1',
  dpkg: 'dpkg',
  unzip: 'unzip',
  tar: 'tar',
  git: 'git'
};

async function checkEnv() {
  if (!isLinux) return { ok: false, error: '仅 Linux 可用' };
  const bins = Object.keys(BIN_TO_PKG);
  const missing = [];
  for (const b of bins) {
    const r = await sh('which', [b], () => {});
    if (r.code !== 0) missing.push(b);
  }
  return {
    ok: true,
    missing,
    packages: missing.map((b) => BIN_TO_PKG[b]).filter(Boolean)
  };
}

// 缺什么装什么，装完再让调用方继续
async function ensureDeps(pkgs, log = () => {}) {
  const want = Array.from(new Set((Array.isArray(pkgs) ? pkgs : []).filter(Boolean)));
  if (!want.length) return { ok: true, installed: [] };
  if (!isLinux) return { ok: false, error: '仅 Linux 可用' };
  log('› 补装依赖：' + want.join(' ') + '\n');
  let res = await sh('pkexec', ['apt-get', 'install', '-y', ...want], log, 600000);
  if (res.code !== 0) {
    log('› 先刷新软件源再试一次\n');
    await sh('pkexec', ['apt-get', 'update'], log, 600000);
    res = await sh('pkexec', ['apt-get', 'install', '-y', ...want], log, 600000);
  }
  if (res.code === 0) return { ok: true, installed: want };
  return {
    ok: false,
    error: '依赖安装失败：' + want.join(' '),
    hint: '可手动执行 sudo apt install ' + want.join(' ')
  };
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
  if (!isLinux) return { linux: false, deb: [], appimage: [] };
  const dpkg = await sh('dpkg-query', ['-W', '-f=${Package}\n']);
  const lines = (text) =>
    text
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
  return {
    linux: true,
    deb: dpkg.code === 0 ? lines(dpkg.out) : [],
    appimage: listAppImages()
  };
}

/* ---------------- 安装 ---------------- */

// 临时目录不用 os.tmpdir()：多数发行版把它挂成 tmpfs，容量按内存算，
// 2G 内存的机器 /tmp 只有 1G，下一个百来兆的包就写爆，报出来还只是一句
// "磁盘空间不足"；而且重启清空，续传记录跟着一起没了。统一落到家目录。
function admitTmp() {
  const home = os.homedir() || process.env.HOME || '';
  const dir = path.join(home || os.tmpdir(), '.eggy', 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function freeBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bsize) * Number(s.bavail);
  } catch (_) {
    return -1;
  }
}

const mbText = (n) => (n / 1048576).toFixed(0) + ' MB';

// 包没装上，半个文件和它的续传记录都是垃圾，留着只会让下次接着烂
function cleanPartial(file) {
  for (const p of [file, file + '.ghd']) {
    try {
      fs.unlinkSync(p);
    } catch (_) {}
  }
}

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
  const res = await sh('pkexec', ['apt-get', 'install', '-y', pkg], log, 600000);
  if (res.code === 0) return { ok: true, method: 'apt', target: pkg };
  return { ok: false, method: 'apt', error: `apt 退出码 ${res.code}`, hint: `可尝试手动执行 sudo apt install ${pkg}` };
}

async function installAppImage(item, log, connections = 0, signal, splitKb = 64) {
  const appDir = path.join(os.homedir(), 'Applications');
  fs.mkdirSync(appDir, { recursive: true });
  const fileName = `${safeName(item.name)}.AppImage`;
  const dest = path.join(appDir, fileName);

  log(`› 下载到 ${dest}\n`);

  let lastLog = 0;
  let dl;
  try {
    dl = await downloader.download(item.install.appimage, dest, {
      connections,
      splitKb,
      signal,
      onProgress: (p) => {
        if (!p || p.done) return;
        const now = Date.now();
        const total = Number(p.total) || 0;
        const got = Number(p.got) || 0;
        if (now - lastLog < 2000 && !total) return;
        lastLog = now;
        const pct = total ? `${Math.floor((got / total) * 100)}%` : '';
        const mb = `${(got / 1048576).toFixed(1)}${total ? `/${(total / 1048576).toFixed(1)}` : ''} MB`;
        log(`   [py] ${pct} ${mb}  ${(Number(p.speed) || 0).toFixed(2)} MB/s  ${Number(p.parts) || 0} 连接\n`);
      }
    });
  } catch (e) {
    cleanPartial(dest);
    return { ok: false, method: 'appimage', error: String((e && e.message) || e) };
  }
  const { bytes, parts, seconds, engine } = dl;
  const secs = Math.max(0.1, Number(seconds) || 0);
  const mbSize = (Number(bytes) || 0) / 1048576;
  log(`✓ 下载完成 ${mbSize.toFixed(1)} MB，${Number(parts) || 0} 连接，${secs.toFixed(1)} 秒，均速 ${(mbSize / secs).toFixed(2)} MB/s${engine === 'native' ? '（原生引擎）' : '（Python 引擎）'}\n`);
  fs.chmodSync(dest, 0o755);

  if (item.install.appimageDesktop) {
    writeDesktopEntry(item.name, dest, null);
    log('› 已创建启动器\n');
  }
  return { ok: true, method: 'appimage', target: dest, bytes };
}

async function installDeb(item, log, connections = 0, signal, splitKb = 64) {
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

  const tmpDir = admitTmp();
  const safe = String(pkg || item.name || 'package').replace(/[^\w.-]/g, '_');
  const dest = path.join(tmpDir, `${safe}.deb`);

  const free = freeBytes(tmpDir);
  if (free >= 0 && free < 32 * 1048576) {
    return {
      ok: false,
      method: 'deb',
      error: `临时目录空间不足：${tmpDir} 只剩 ${mbText(free)}`
    };
  }

  log(`› 下载安装包 ${safe}.deb（临时目录 ${tmpDir}，可用 ${free >= 0 ? mbText(free) : '未知'}）\n`);

  // 目标大小要等引擎报了才知道，拿到就核对一次，不够就别白下
  // 每轮下载换一个 controller：卡住时 abort 才能真的掐断这一轮
  let ctrl = new AbortController();
  const merged = () => (signal && AbortSignal.any ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal);
  let shortSpace = '';
  let sizeChecked = false;
  let resumeNoted = false;
  let lastPct = 0;

  let lastLog = 0;
  let declaredTotal = 0;
  let lastGot = 0;
  let stallSince = 0;
  let needSmall = 0;
  const STALL_MS = 12000;
  // 小包用几十上百条连接反而更慢：分片细、握手多、尾部排队。按大小自动收一收。
  const smallConns = (total) => {
    const mb = total / 1048576;
    if (mb <= 4) return 2;
    if (mb <= 10) return 4;
    if (mb <= 30) return 8;
    if (mb <= 80) return 16;
    return 0;
  };
  const attempt = (conns, sig) =>
    downloader.download(url, dest, {
      connections: conns,
      splitKb,
      signal: sig,
      onLog: log,
      onProgress: (p) => {
        if (!p || p.done) return;
        if (p.resume && !resumeNoted) {
          resumeNoted = true;
          log('   ↻ 发现上次没下完的分片记录，这次是续传\n');
        }
        const total = Number(p.total) || 0;
        const got = Number(p.got) || 0;
        if (total) declaredTotal = total;
        if (!sizeChecked && total) {
          sizeChecked = true;
          const f = freeBytes(tmpDir);
          if (f >= 0 && total > f) {
            shortSpace = `磁盘空间不够：这个包 ${mbText(total)}，${tmpDir} 只剩 ${mbText(f)}`;
            log('✗ ' + shortSpace + '\n');
            ctrl.abort();
            return;
          }
          const cap = smallConns(total);
          if (cap && conns > cap) {
            needSmall = cap;
            log(`› 这个包只有 ${mbText(total)}，${conns} 条连接反而更慢，改成 ${cap} 条重下\n`);
            ctrl.abort();
            return;
          }
        }
        if (total) lastPct = Math.floor((got / total) * 100);
        // 看门狗：连着十几秒一个字节都没进来，就别干等了，换单连接把剩余部分续上
        if (got > lastGot) {
          lastGot = got;
          stallSince = Date.now();
        } else if (!stallSince) {
          stallSince = Date.now();
        } else if (Date.now() - stallSince > STALL_MS) {
          log(`› 停在 ${lastPct}% 已经 ${Math.round(STALL_MS / 1000)} 秒没动静，改单连接续传\n`);
          ctrl.abort();
          return;
        }
        const now = Date.now();
        if (now - lastLog < 1500 && !total) return;
        lastLog = now;
        const pct = total ? `${Math.floor((got / total) * 100)}%` : '';
        const mb = `${(got / 1048576).toFixed(1)}${total ? `/${(total / 1048576).toFixed(1)}` : ''} MB`;
        const speed = Number(p.speed) || 0;
        log(`   [py] ${pct} ${mb}  ${speed.toFixed(2)} MB/s  ${Number(p.parts) || 0} 连接\n`);
      }
    });

  let dl = null;
  let connsNow = connections;
  const fail = (msg) => {
    cleanPartial(dest);
    return { ok: false, method: 'deb', error: msg };
  };
  for (let round = 0; round < 3; round += 1) {
    ctrl = new AbortController();
    try {
      dl = await attempt(connsNow, merged());
      break;
    } catch (e) {
      const errText = String((e && e.message) || e);
      if (shortSpace) return fail(shortSpace);
      if (needSmall) {
        connsNow = needSmall;
        needSmall = 0;
        continue;
      }
      // 卡住了（看门狗触发、或引擎尾部报错）：只要有进度就续传补完，不必整包重下
      if (round < 2 && (stallSince || lastPct >= 90) && lastPct > 0) {
        connsNow = 1;
        stallSince = 0;
        lastGot = 0;
        log(`› 已下 ${lastPct}%，剩下的用 1 条连接续上\n`);
        continue;
      }
      return fail(errText);
    }
  }
  if (!dl) return fail('下载没有成功');
  const { bytes, parts, seconds, engine } = dl;
  const secs = Math.max(0.1, Number(seconds) || 0);
  const mbSize = (Number(bytes) || 0) / 1048576;
  log(`✓ 下载完成 ${mbSize.toFixed(1)} MB，${Number(parts) || 0} 连接，${secs.toFixed(1)} 秒，均速 ${(mbSize / secs).toFixed(2)} MB/s${engine === 'native' ? '（原生引擎）' : '（Python 引擎）'}\n`);

  // 引擎说自己下完了，就以磁盘上的实际大小为准对一次账：
  // 尾部丢片时引擎照样 exit 0，但文件是残的，直接交给 apt 只会白装一轮
  let onDisk = -1;
  try {
    onDisk = fs.statSync(dest).size;
  } catch (_) {}
  logger.write('deb', 'INFO', [`落盘 ${onDisk} 字节，引擎报 ${Number(bytes) || 0}，目标 ${declaredTotal || '未知'}`]);
  if (onDisk <= 0) {
    cleanPartial(dest);
    return { ok: false, method: 'deb', error: '下载结束但文件不在磁盘上（可能是权限或路径问题）' };
  }
  const expect = Number(bytes) || declaredTotal || 0;
  if (expect && onDisk < expect) {
    const lost = `拿到 ${mbText(onDisk)}，应该有 ${mbText(expect)}`;
    log(`› 文件不完整（${lost}），改单连接再补一次\n`);
    logger.write('deb', 'WARN', [lost]);
    try {
      ctrl = new AbortController();
      dl = await attempt(1, merged());
      onDisk = fs.statSync(dest).size;
    } catch (e) {
      cleanPartial(dest);
      return { ok: false, method: 'deb', error: `安装包下载不完整（${lost}），补尾也失败了：${String((e && e.message) || e)}` };
    }
    if (expect && onDisk < expect) {
      cleanPartial(dest);
      return { ok: false, method: 'deb', error: `安装包下载不完整（${mbText(onDisk)} / ${mbText(expect)}），已清掉残包，请重试` };
    }
    log(`✓ 补完，实际 ${mbText(onDisk)}\n`);
  }

  // 先看包里声明的依赖，能提前告诉用户这包装不装得了
  let depends = '';
  let realPkg = '';
  try {
    const meta = await sh('dpkg-deb', ['-I', dest], () => {});
    if (meta.code !== 0) {
      cleanPartial(dest);
      return {
        ok: false,
        method: 'deb',
        error: '这个 deb 打不开（dpkg-deb 读不了），包多半是坏的或者根本没下完'
      };
    }
    const raw = String(meta.out || '');
    const pm = raw.match(/^\s*Package:\s*(\S+)/im);
    if (pm) realPkg = pm[1].trim();
    const m = raw.match(/Depends:\s*(.+)/i);
    if (m) depends = m[1].trim();
  } catch (_) {}

  // 包声明了什么就先装什么，装不上的留给后面 dpkg 兜底
  if (depends) {
    const names = depends
      .split(',')
      .map((s) => s.trim().split(/\s*[|(]/)[0].trim().replace(/:any$/, ''))
      .filter((n) => n && !n.startsWith('${'));
    if (names.length) {
      log('› 包声明依赖：' + names.join(' ') + '，先尝试补装\n');
      await sh('pkexec', ['apt-get', 'install', '-y', ...names], log, 600000);
    }
  }

  log('› 安装中，会弹出授权窗口\n');

  const outOf = (r) => String((r && r.out) || '');
  // 这些字样说明缺的依赖在源里根本找不到，再往下硬装只会留下半截包
  const depBlocked = (t) =>
    /Unable to locate package|not installable|unmet dependenc|not going to be installed|dependency problems|依赖关系|but it is not installed/i.test(
      t
    );
  const depFail = (extra) => {
    cleanPartial(dest);
    return {
      ok: false,
      method: 'deb',
      error: extra || '依赖装不上，停在这里了（没往系统里塞半成品）',
      hint: depends
        ? `它要的依赖是「${depends}」。星火里不少包是给 deepin / UOS 打的，Debian 上缺 deepin 专有组件（deepin-wine6-stable、spark-dwine-helper 这类），这是包本身的问题，不是下载出错。`
        : '缺依赖，而软件源里找不到，装不了。'
    };
  };

  // apt 能顺带解决依赖，失败再退回 dpkg
  let res = await sh('pkexec', ['apt-get', 'install', '-y', dest], log, 600000);
  if (res.code !== 0) {
    if (depBlocked(outOf(res))) return depFail();
    log('› apt 未成功，改用 dpkg 直接安装\n');
    res = await sh('pkexec', ['dpkg', '-i', dest], log, 300000);
    if (res.code !== 0 && depBlocked(outOf(res))) {
      // dpkg 已经把文件摊开了但配置不了，必须清掉，否则系统一直报 broken
      log('› 依赖没满足，把这次半装的内容清掉\n');
      if (realPkg) await sh('pkexec', ['dpkg', '--purge', realPkg], log, 120000);
      return depFail('依赖缺失，装不上；已经把这次半装的包清掉了');
    }
  }

  cleanPartial(dest);

  if (res.code === 0) return { ok: true, method: 'deb', target: realPkg || pkg, bytes };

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
      : '缺依赖，而软件源里找不到，装不了。'
  };
}

async function install(item, { log = () => {}, connections = 0, signal = null, splitKb = 64 } = {}) {
  const plan = (item && item.install) || {};

  if (!isLinux) {
    log('当前运行环境不是 Linux，安装动作无法执行。\n');
    return {
      ok: false,
      error: '当前系统不是 Linux',
      hint: '该应用需要在 Linux 桌面上运行安装动作；本机可用于预览界面。'
    };
  }

  if (plan.deb && plan.url) return installDeb(item, log, connections, signal, splitKb);
  if (plan.apt) return installApt(plan.apt, log);
  if (plan.appimage) return installAppImage(item, log, connections, signal, splitKb);
  if (plan.snap) {
    log(`› 通过 snap 安装 ${plan.snap}\n`);
    const res = await sh('pkexec', ['snap', 'install', plan.snap], log, 600000);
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

async function updatePackages(ids, log = () => {}, catalog = [], opts = {}) {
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
    const res = await install(app, {
      log,
      connections: opts.connections || 0,
      splitKb: opts.splitKb || 64
    });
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
  if (plan.deb) {
    log(`› 卸载 ${plan.deb}\n`);
    const res = await sh('pkexec', ['apt-get', 'remove', '-y', plan.deb], log, 600000);
    return res.code === 0
      ? { ok: true, method: 'deb', target: plan.deb }
      : { ok: false, method: 'deb', error: `apt-get 退出码 ${res.code}` };
  }
  if (plan.apt) {
    log(`› 卸载 ${plan.apt}\n`);
    const res = await sh('pkexec', ['apt-get', 'remove', '-y', plan.apt], log, 600000);
    return res.code === 0
      ? { ok: true, method: 'apt', target: plan.apt }
      : { ok: false, method: 'apt', error: `apt-get 退出码 ${res.code}` };
  }
  if (plan.snap) {
    log(`› 卸载 ${plan.snap}\n`);
    const res = await sh('pkexec', ['snap', 'remove', plan.snap], log, 600000);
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

module.exports = {
  probe,
  detectTools,
  checkEnv,
  ensureDeps,
  ensureAuth,
  install,
  installDeb,
  uninstall,
  listUpdates,
  updatePackages,
  cancel
};
