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

function sh(cmd, args, onLog, timeoutMs = 0, label = '') {
  return new Promise((resolve) => {
    const cmdline = label || `$ ${cmd} ${args.join(' ')}`;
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
    return { linux: false, apt: false, snap: false, pkexec: false, pkexecUsable: false, pkexecWhy: '' };
  }
  const has = async (bin) => (await sh('which', [bin])).code === 0;
  const [apt, snap, pkexec] = await Promise.all([has('apt-get'), has('snap'), has('pkexec')]);
  // pkexec 靠 setuid root 才能提权：权限位被改过就只剩「must be setuid root」这一句，
  // 说成「未取得授权」会把人往错方向带，这里提前查出来
  let pkexecUsable = false;
  let pkexecWhy = '';
  if (pkexec) {
    const which = await sh('which', ['pkexec']);
    const bin = String(which.out || '').trim().split('\n')[0];
    try {
      const st = fs.statSync(bin);
      const okMode = Boolean(st.mode & 0o4000);
      const okOwner = st.uid === 0;
      if (!okMode || !okOwner) {
        pkexecWhy = `${bin} 没有 setuid root 权限（当前 ${st.uid === 0 ? 'root' : 'uid ' + st.uid}:${(st.mode & 0o7777).toString(8)}），系统不让它提权`;
      } else {
        pkexecUsable = true;
      }
    } catch (e) {
      pkexecWhy = `读不到 ${bin} 的权限：${String((e && e.message) || e)}`;
    }
  }
  return { linux: true, apt, snap, pkexec, pkexecUsable, pkexecWhy };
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
  if (!tools.pkexecUsable) {
    log('✗ ' + tools.pkexecWhy + '\n');
    return {
      ok: false,
      error: 'pkexec 没有提权权限，弹不出授权窗口',
      hint: `${tools.pkexecWhy}。修回来：sudo chown root:root /usr/bin/pkexec && sudo chmod 4755 /usr/bin/pkexec`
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
  if (!isLinux) return { linux: false, deb: [], appimage: [], xz: [] };
  const dpkg = await sh('dpkg-query', ['-W', '-f=${Package}\n']);
  const lines = (text) =>
    text
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
  return {
    linux: true,
    deb: dpkg.code === 0 ? lines(dpkg.out) : [],
    appimage: listAppImages(),
    xz: listXz()
  };
}

/* 从 ~/.local/opt 里认出商店自己解压出来的那些（带 .appdock.json 的） */
function listXz() {
  const out = [];
  try {
    for (const d of fs.readdirSync(optRoot(), { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      if (fs.existsSync(path.join(optRoot(), d.name, '.appdock.json'))) out.push(d.name);
    }
  } catch (_) {}
  return out;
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

// 单引号安全转义，root 脚本里拼路径和包名都走它
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// 装任何东西之前先清掉停在半装状态（iF/iU/iH）的包：
// 上次装失败的残包会把整个 dpkg 库拖成 broken，之后连普通安装都会被连坐。
// dpkg / apt / libc / init / 内核这些关键包一律不碰。
function cleanBadLines(exclude) {
  return [
    `BAD=$(dpkg-query -W -f='\${db:Status-Abbrev} \${Package}\\n' 2>/dev/null | awk '$1 ~ /^.F|^.U|^.H/ {print $2}' | grep -vxE 'dpkg|apt|apt-get|libc6|base-files|libc-bin|init|systemd|linux-image.*|linux-headers.*' | grep -vx ${shq(exclude || '__none__')} | tr '\\n' ' ')`,
    'if [ -n "$BAD" ]; then',
    '  echo "APPDOCK_BAD=$BAD"',
    '  dpkg --purge $BAD >/dev/null 2>&1',
    '  echo "APPDOCK_RC purgebad=$?"',
    'fi'
  ];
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
  if (!tools.pkexecUsable) {
    return {
      ok: false,
      method: 'apt',
      error: 'pkexec 没有提权权限，弹不出授权窗口',
      hint: `${tools.pkexecWhy}。修回来：sudo chown root:root /usr/bin/pkexec && sudo chmod 4755 /usr/bin/pkexec`
    };
  }
  // apt-fast 是 apt 的多线程前端，装了就用它，没装就退回 apt-get
  const probe = await sh('sh', ['-c', 'command -v apt-fast'], () => {}, 8000);
  const exe = probe.code === 0 && String(probe.out || '').trim() ? 'apt-fast' : 'apt-get';
  log(`› 通过 ${exe} 安装 ${pkg}（只弹一次授权窗口）\n`);

  const script = [
    'export DEBIAN_FRONTEND=noninteractive',
    ...cleanBadLines(pkg),
    `${exe} install -y ${shq(pkg)}`,
    'APPDOCK_APT=$?',
    'echo "APPDOCK_RC apt=$APPDOCK_APT"'
  ].join('\n');

  const res = await sh('pkexec', ['/bin/sh', '-c', script], log, 900000, `$ pkexec ${exe} install ${pkg}`);
  const out = String(res.out || '');
  const rc = (out.match(/APPDOCK_RC apt=(\d+)/) || [])[1];
  const bad = ((out.match(/APPDOCK_BAD=([^\n]*)/) || [])[1] || '').trim();
  if (bad) log(`› 顺手清掉了系统里装坏的包：${bad}\n`);
  if (rc === '0') return { ok: true, method: 'apt', target: pkg };
  if (res.code === -2) return { ok: false, method: 'apt', error: '安装超时，授权窗口没有响应' };
  return {
    ok: false,
    method: 'apt',
    error: `apt 退出码 ${rc || res.code}`,
    hint: `可尝试手动执行 sudo ${exe} install ${pkg}`
  };
}

async function installAppImage(item, log, connections = 0, signal, splitKb = 64, sparkThreads = 0) {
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
      sparkThreads,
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

  // AppImage 不是系统包，装完要自己给个启动器，否则应用菜单里看不到它
  writeDesktopEntry(item.name, dest, null);
  log('› 已创建启动器\n');
  return { ok: true, method: 'appimage', target: dest, bytes };
}

/* ---- tar.xz：解压到 ~/.local/opt/<名字>，在里面找 .desktop 或可执行文件，自己写启动器 ---- */

function optRoot() {
  const dir = path.join(os.homedir(), '.local', 'opt');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function isExecutable(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || !(st.mode & 0o111)) return false;
    const name = path.basename(p);
    if (/\.(png|jpg|jpeg|svg|ico|desktop|md|txt|json|xml|so|a|dll)$/i.test(name)) return false;
    return true;
  } catch (_) {
    return false;
  }
}

function findDesktopFiles(root, depth = 0, out = []) {
  if (depth > 3) return out;
  let list = [];
  try {
    list = fs.readdirSync(root, { withFileTypes: true });
  } catch (_) {
    return out;
  }
  for (const d of list) {
    const p = path.join(root, d.name);
    if (d.isDirectory()) findDesktopFiles(p, depth + 1, out);
    else if (/\.desktop$/i.test(d.name)) out.push(p);
  }
  return out;
}

function findBinaries(root, depth = 0, out = []) {
  if (depth > 3) return out;
  let list = [];
  try {
    list = fs.readdirSync(root, { withFileTypes: true });
  } catch (_) {
    return out;
  }
  for (const d of list) {
    const p = path.join(root, d.name);
    if (d.isDirectory()) {
      if (/(share|doc|icons|locale|man|licenses?)/i.test(d.name)) continue;
      findBinaries(p, depth + 1, out);
    } else if (isExecutable(p)) {
      out.push(p);
    }
  }
  return out;
}

async function installXz(item, log, connections = 0, signal, splitKb = 64, sparkThreads = 0) {
  const plan = item.install || {};
  const url = plan.xz;
  if (!url) return { ok: false, method: 'xz', error: '缺少下载地址' };

  const safe = safeName(plan.xzPkg || item.name || 'package');
  const tmpDir = admitTmp();
  const ver = String(item.version || '').replace(/[^\w.+-]/g, '_') || 'x';
  const tmpFile = path.join(tmpDir, `${safe}-${ver}.tar.xz`);
  try {
    for (const f of fs.readdirSync(tmpDir)) {
      if (f.startsWith(safe + '-') && /\.tar\.(xz|gz)$/i.test(f)) cleanPartial(path.join(tmpDir, f));
    }
  } catch (_) {}

  log(`› 下载 tar 包到 ${tmpFile}\n`);
  let lastLog = 0;
  const onProgress = (p) => {
    if (!p || p.done) return;
    const now = Date.now();
    const total = Number(p.total) || 0;
    const got = Number(p.got) || 0;
    if (now - lastLog < 2000 && !total) return;
    lastLog = now;
    const pct = total ? `${Math.floor((got / total) * 100)}%` : '';
    const mb = `${(got / 1048576).toFixed(1)}${total ? `/${(total / 1048576).toFixed(1)}` : ''} MB`;
    log(`   [py] ${pct} ${mb}  ${(Number(p.speed) || 0).toFixed(2)} MB/s  ${Number(p.parts) || 0} 连接\n`);
  };

  let dl = null;
  for (let round = 0; round < 2; round += 1) {
    try {
      dl = await downloader.download(url, tmpFile, {
        connections,
        splitKb,
        sparkThreads,
        signal: round ? null : signal,
        onProgress
      });
      break;
    } catch (e) {
      if (round === 1) {
        cleanPartial(tmpFile);
        return { ok: false, method: 'xz', error: `下载失败：${String((e && e.message) || e)}` };
      }
      log('› 下载断了，续一次\n');
    }
  }
  if (!dl) {
    cleanPartial(tmpFile);
    return { ok: false, method: 'xz', error: '下载没有成功' };
  }
  const mbSize = (Number(dl.bytes) || 0) / 1048576;
  log(`✓ 下载完成 ${mbSize.toFixed(1)} MB，${Number(dl.parts) || 0} 连接\n`);

  const root = path.join(optRoot(), safe);
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch (_) {}
  fs.mkdirSync(root, { recursive: true });

  log('› 解压\n');
  const tar = await sh('tar', ['-xf', tmpFile, '-C', root], log, 600000);
  cleanPartial(tmpFile);
  if (tar.code !== 0) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (_) {}
    return { ok: false, method: 'xz', error: `解压失败（tar 退出码 ${tar.code}）` };
  }

  // 多数包是单层目录，剥掉那层，后面找东西更简单
  let base = root;
  try {
    const top = fs.readdirSync(root);
    if (top.length === 1 && fs.statSync(path.join(root, top[0])).isDirectory()) base = path.join(root, top[0]);
  } catch (_) {}

  // 优先用它自带的 .desktop 里的 Exec；没有就在包里挑一个可执行文件
  let execPath = '';
  const desks = findDesktopFiles(base);
  if (desks.length) {
    for (const d of desks) {
      try {
        const txt = fs.readFileSync(d, 'utf8');
        const m = txt.match(/^\s*Exec\s*=\s*(.+)$/m);
        if (!m) continue;
        const cmd = m[1].replace(/%[fFuUdDnNickvm]/g, '').replace(/\s+/g, ' ').trim();
        const first = cmd.split(' ')[0];
        if (path.isAbsolute(first) && fs.existsSync(first)) {
          execPath = cmd;
          break;
        }
        const inPkg = path.join(base, first.replace(/^\.\//, ''));
        if (fs.existsSync(inPkg)) {
          execPath = `"${inPkg}"`;
          break;
        }
      } catch (_) {}
    }
  }
  if (!execPath) {
    const bins = findBinaries(base);
    const pickBin =
      bins.find((b) => new RegExp('^' + safe.replace(/[^\w]/g, '.') + '$', 'i').test(path.basename(b))) ||
      bins.find((b) => /bin$/.test(path.dirname(b))) ||
      bins[0];
    if (pickBin) execPath = `"${pickBin}"`;
  }

  if (!execPath) {
    return {
      ok: false,
      method: 'xz',
      error: '解压完了，但包里找不到能启动的程序',
      hint: '这个 tar 包可能只是运行库或源码，去官网看看有没有更合适的安装包。'
    };
  }

  writeDesktopEntry(item.name, execPath, null);
  try {
    fs.writeFileSync(
      path.join(root, '.appdock.json'),
      JSON.stringify({ name: item.name, pkg: safe, exec: execPath, url, version: ver, at: new Date().toISOString() }),
      'utf8'
    );
  } catch (_) {}
  log(`› 已解压到 ${root}，启动器指向 ${execPath}\n`);
  return { ok: true, method: 'xz', target: root, exec: execPath };
}

async function installDeb(item, log, connections = 0, signal, splitKb = 64, sparkThreads = 0) {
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
  if (!tools.pkexecUsable) {
    return {
      ok: false,
      method: 'deb',
      error: 'pkexec 没有提权权限，弹不出授权窗口',
      hint: `${tools.pkexecWhy}。修回来：sudo chown root:root /usr/bin/pkexec && sudo chmod 4755 /usr/bin/pkexec`
    };
  }

  const tmpDir = admitTmp();
  const safe = String(pkg || item.name || 'package').replace(/[^\w.-]/g, '_');
  // 临时包按「包名-版本号」命名。版本变了文件名就变，引擎的续传记录也就
  // 接不上上一个版本的残片，不会再拼出一个「大小刚好、内容错位」的坏 deb
  // （0.5.15 升 0.5.16 就是这么炸的）。自更新没带 version，从下载地址里猜。
  const guessed = ((String(url || '').match(/[_/-]v?(\d+\.\d+(?:\.\d+)?[\w.]*)/) || [])[1] || '');
  const ver = String(item.version || plan.version || guessed || '').replace(/[^\w.+-]/g, '_');
  const dest = path.join(tmpDir, `${safe}${ver ? '-' + ver : ''}.deb`);
  try {
    const staleRe = new RegExp('^' + safe.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:-[^/]*)?\\.deb$');
    for (const f of fs.readdirSync(tmpDir)) {
      if (staleRe.test(f) && path.join(tmpDir, f) !== dest) {
        cleanPartial(path.join(tmpDir, f));
      }
    }
  } catch (_) {}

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
  const STALL_MS = 12000;
  const attempt = (conns, sig) =>
    downloader.download(url, dest, {
      connections: conns,
      splitKb,
      sparkThreads,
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

  // 字节数对不代表内容对：老分片拼进新包时大小正好也能对上。
  // 真解一遍 data.tar（dpkg-deb -c），解不开就扔掉重下。
  const readable = async () => {
    const r = await sh('dpkg-deb', ['-c', dest], () => {}, 180000);
    return r.code === 0;
  };
  if (!(await readable())) {
    log('› 这个包解不开（分片可能来自上一个版本），扔掉重下一次\n');
    logger.write('deb', 'WARN', ['dpkg-deb -c 失败，判定坏包，重新下载']);
    cleanPartial(dest);
    try {
      ctrl = new AbortController();
      dl = await attempt(connsNow, merged());
      onDisk = fs.statSync(dest).size;
    } catch (e) {
      cleanPartial(dest);
      return { ok: false, method: 'deb', error: `安装包解压失败，重下也没成功：${String((e && e.message) || e)}` };
    }
    if (!(await readable())) {
      cleanPartial(dest);
      return {
        ok: false,
        method: 'deb',
        error: '下载下来的安装包是坏的（解压不了），已经清掉残包',
        hint: '这不是依赖问题。再点一次安装会重新下一个完整的包。'
      };
    }
    log('✓ 重下的包能正常解开\n');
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

  const outOf = (r) => String((r && r.out) || '');
  const depFail = (extra, cleaned) => {
    cleanPartial(dest);
    return {
      ok: false,
      method: 'deb',
      error: extra || '依赖装不上，停在这里了',
      hint: cleaned
        ? '半装的内容已经清掉了，系统没有留在 broken 状态。'
        : depends
          ? `它要的依赖是「${depends}」。星火里不少包是给 deepin / UOS 打的，Debian 上缺 deepin 专有组件（deepin-wine6-stable、spark-dwine-helper 这类），这是包本身的问题，不是下载出错。`
          : '缺依赖，而软件源里找不到，装不了。'
    };
  };

  // 整段安装只用一次提权：干活的脚本一次性交给 root shell，
  // 不再 apt 一次、dpkg 一次、修依赖再一次地反复弹授权。
  const depNames = depends
    ? depends
        .split(',')
        .map((s) => s.trim().split(/\s*[|(]/)[0].trim().replace(/:any$/, ''))
        .filter((n) => n && !n.startsWith('${'))
    : [];
  const depList = depNames.map(shq).join(' ');

  const script = [
    'export DEBIAN_FRONTEND=noninteractive',
    ...cleanBadLines(realPkg),
    // 再空跑一遍解析依赖
    `if apt-get install -s -y ${shq(dest)} >/dev/null 2>&1; then`,
    `  apt-get install -y ${shq(dest)}`,
    '  APPDOCK_APT=$?',
    '  echo "APPDOCK_RC apt=$APPDOCK_APT"',
    '  if [ "$APPDOCK_APT" -ne 0 ]; then',
    '    echo "APPDOCK_FALLBACK=dpkg"',
    `    dpkg -i ${shq(dest)}`,
    '    APPDOCK_DPKG=$?',
    '    echo "APPDOCK_RC dpkg=$APPDOCK_DPKG"',
    ...(realPkg
      ? [
          '    if [ "$APPDOCK_DPKG" -ne 0 ]; then',
          `      st=$(dpkg-query -W -f='\${Status}' ${shq(realPkg)} 2>/dev/null || true)`,
          '      case "$st" in',
          '        *installed*) ;;',
          `        *) dpkg --purge ${shq(realPkg)} >/dev/null 2>&1 && echo "APPDOCK_RC purged=1" ;;`,
          '      esac',
          '    fi'
        ]
      : []),
    '  fi',
    'else',
    '  echo "APPDOCK_SIM=fail"',
    // 模拟不过也可能只是系统里别的包在闹（比如装不上的星火包拖着 dpkg），
    // 只要这个包自己的依赖全都在，就直接 dpkg 装，不再被别人的破包连坐。
    ...(depList
      ? [
          '  MISSING=""',
          `  for d in ${depList}; do dpkg -s "$d" >/dev/null 2>&1 || MISSING="$MISSING $d"; done`,
          '  if [ -z "$MISSING" ]; then',
          '    echo "APPDOCK_SELFOK=1"',
          `    dpkg -i ${shq(dest)}`,
          '    APPDOCK_DPKG=$?',
          '    echo "APPDOCK_RC dpkg=$APPDOCK_DPKG"',
          '  else',
          '    echo "APPDOCK_MISSING=$MISSING"',
          `    apt-get install -s -y ${shq(dest)} 2>&1 | tail -n 12`,
          '  fi'
        ]
      : [
          '  MISSING=1',
          '  echo "APPDOCK_MISSING=(包没写依赖)"',
          `  apt-get install -s -y ${shq(dest)} 2>&1 | tail -n 12`
        ]),
    'fi'
  ].join('\n');

  log('› 安装中，只弹一次授权窗口\n');
  const res = await sh('pkexec', ['/bin/sh', '-c', script], log, 900000, '$ pkexec sh（安装包 + 依赖，一步到位）');
  cleanPartial(dest);

  const out = outOf(res);
  const rcApt = (out.match(/APPDOCK_RC apt=(\d+)/) || [])[1];
  const rcDpkg = (out.match(/APPDOCK_RC dpkg=(\d+)/) || [])[1];
  const simFail = /APPDOCK_SIM=fail/.test(out);
  const purged = /APPDOCK_RC purged=1/.test(out);
  const missing = ((out.match(/APPDOCK_MISSING=([^\n]*)/) || [])[1] || '').trim();
  const badCleaned = ((out.match(/APPDOCK_BAD=([^\n]*)/) || [])[1] || '').trim();

  if (rcApt === '0' || rcDpkg === '0') {
    if (badCleaned) log(`› 顺手清掉了系统里装坏的包：${badCleaned}\n`);
    return { ok: true, method: 'deb', target: realPkg || pkg, bytes };
  }

  if (res.code === -2) {
    return { ok: false, method: 'deb', error: '安装超时，授权窗口没有响应' };
  }
  // 解压阶段就断了，和依赖半点关系没有，别把这锅扣给依赖
  const brokenArchive =
    /internal (?:gzip|zstd|xz|bzip2) read error|invalid distance code|unexpected end of file|cannot copy extracted data|not a debian format archive|archive has no data|corrupt|Bad archive|dpkg-deb: error/i;
  if (brokenArchive.test(out)) {
    cleanPartial(dest);
    return {
      ok: false,
      method: 'deb',
      error: '安装包内容是坏的（dpkg 解压到一半就断了），残包已清掉',
      hint: '这不是依赖问题：文件本身不完整或拼错了。再点一次安装，会重新下一个完整的包。'
    };
  }
  if (missing && !/^\(/.test(missing)) {
    cleanPartial(dest);
    return {
      ok: false,
      method: 'deb',
      error: `缺这几个依赖，装不了：${missing.trim()}`,
      hint: `软件源里装不上「${missing.trim()}」。星火里不少包是给 deepin / UOS 打的，Debian 上缺 deepin 专有组件（deepin-wine6-stable、spark-dwine-helper 这类），是包本身的问题。`
    };
  }
  if (simFail) {
    return depFail('这个包在这台机器上装不了：它要的依赖在软件源里配不齐（系统没被动过）');
  }
  if (rcDpkg && rcDpkg !== '0') {
    return depFail(
      purged ? '依赖缺失，装不上；已经把这次半装的包清掉了' : '依赖缺失，装不上',
      purged
    );
  }

  // 从输出里挑出真正的错误行，别让用户对着一屏乱码猜
  const tail = out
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

async function install(item, { log = () => {}, connections = 0, signal = null, splitKb = 64, sparkThreads = 0 } = {}) {
  const plan = (item && item.install) || {};

  if (!isLinux) {
    log('当前运行环境不是 Linux，安装动作无法执行。\n');
    return {
      ok: false,
      error: '当前系统不是 Linux',
      hint: '该应用需要在 Linux 桌面上运行安装动作；本机可用于预览界面。'
    };
  }

  // 系统源里直接有包名的先走 apt：依赖自动解决，装完还能随系统更新
  if (plan.apt) return installApt(plan.apt, log);
  if (plan.deb && plan.url) return installDeb(item, log, connections, signal, splitKb, sparkThreads);
  if (plan.appimage) return installAppImage(item, log, connections, signal, splitKb, sparkThreads);
  if (plan.xz) return installXz(item, log, connections, signal, splitKb, sparkThreads);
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
  // 商店自己解压的那些不归包管理器管，直接删目录和启动器
  if (plan.xz) {
    const safe = safeName(plan.xzPkg || 'package');
    const root = path.join(optRoot(), safe);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (_) {}
    try {
      fs.unlinkSync(path.join(os.homedir(), '.local', 'share', 'applications', `appdock-${safe}.desktop`));
    } catch (_) {}
    log(`› 已删除 ${root}\n`);
    return { ok: true, method: 'xz', target: root };
  }
  if (plan.appimage) {
    const dest = path.join(os.homedir(), 'Applications', `${safeName(item.name)}.AppImage`);
    try {
      fs.unlinkSync(dest);
    } catch (_) {}
    try {
      fs.unlinkSync(path.join(os.homedir(), '.local', 'share', 'applications', `appdock-${safeName(item.name)}.desktop`));
    } catch (_) {}
    return { ok: true, method: 'appimage', target: dest };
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

/* 启动已安装的应用：不动 root，找它自己的 .desktop 入口拉起来 */
async function launch(item, { log = () => {} } = {}) {
  if (!isLinux) return { ok: false, error: '当前系统不是 Linux' };
  const plan = (item && item.install) || {};

  if (plan.snap) {
    spawn('snap', ['run', plan.snap], { detached: true, stdio: 'ignore' }).unref();
    log(`› 启动 ${plan.snap}\n`);
    return { ok: true, target: plan.snap };
  }

  // 商店自己解压的：manifest 里记着启动命令，直接拉
  if (plan.xz) {
    const man = path.join(optRoot(), safeName(plan.xzPkg || 'package'), '.appdock.json');
    try {
      const j = JSON.parse(fs.readFileSync(man, 'utf8'));
      if (j && j.exec) {
        spawn('/bin/sh', ['-c', `exec ${j.exec}`], { detached: true, stdio: 'ignore' }).unref();
        log(`› 启动 ${j.exec}\n`);
        return { ok: true, target: j.exec };
      }
    } catch (_) {}
    return { ok: false, error: '这个应用没有记录启动命令', hint: '重新安装一次就能修好启动项。' };
  }

  if (plan.appimage) {
    const dest = path.join(os.homedir(), 'Applications', `${safeName(item.name)}.AppImage`);
    if (!fs.existsSync(dest)) return { ok: false, error: `AppImage 不在 ${dest}，可能已经删掉了` };
    spawn(dest, [], { detached: true, stdio: 'ignore' }).unref();
    log(`› 启动 ${dest}\n`);
    return { ok: true, target: dest };
  }

  const pkg = plan.deb || plan.apt || '';
  if (!pkg) return { ok: false, error: '这个条目没有可启动的程序' };

  const owner = await sh('dpkg-query', ['-L', pkg], () => {}, 15000);
  const desktops = String(owner.out || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((f) => f.endsWith('.desktop') && /\/applications\//.test(f));

  if (!desktops.length) {
    return {
      ok: false,
      error: '没找到可启动的桌面入口',
      hint: '这个包可能只提供命令行工具，或者需要重新登录桌面后启动项才会刷新。'
    };
  }

  for (const f of desktops) {
    const id = path.basename(f);
    const r = await sh('gtk-launch', [id], () => {}, 12000);
    if (r.code === 0) {
      log(`› 启动 ${id}\n`);
      return { ok: true, target: id };
    }
  }

  for (const f of desktops) {
    try {
      const txt = fs.readFileSync(f, 'utf8');
      const m = txt.match(/^\s*Exec\s*=\s*(.+)$/m);
      if (!m) continue;
      const cmd = m[1].replace(/%[fFuUdDnNickvm]/g, '').replace(/\s+/g, ' ').trim();
      if (!cmd) continue;
      spawn('/bin/sh', ['-c', `exec ${cmd}`], { detached: true, stdio: 'ignore' }).unref();
      log(`› 启动 ${path.basename(f)}\n`);
      return { ok: true, target: path.basename(f) };
    } catch (_) {
      /* 换下一个 */
    }
  }

  return { ok: false, error: '启动失败', hint: '桌面入口存在但拉不起来，可能缺少运行依赖。' };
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
  launch,
  listUpdates,
  updatePackages,
  cancel
};
