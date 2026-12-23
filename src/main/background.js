const { Notification, app } = require('electron');
const { execFile } = require('node:child_process');

let timer = null;
let kickoff = null;
let running = false;
let deps = null;
let lastSelfTag = '';
let lastAppsKey = '';

// Linux 优先走 libnotify，装不到就退回 notify-send 命令行
function notify(title, body, onClick) {
  const t = String(title || 'eggy 应用商店');
  const b = String(body || '');
  try {
    if (Notification.isSupported()) {
      const n = new Notification({ title: t, body: b });
      if (typeof onClick === 'function') {
        n.on('click', () => {
          try { onClick(); } catch (_) {}
        });
      }
      n.show();
      return true;
    }
  } catch (_) {}
  try {
    execFile('notify-send', ['-a', 'eggy 应用商店', t, b], () => {});
    return true;
  } catch (_) {
    return false;
  }
}

async function tick(force) {
  if (!deps || running) return;
  running = true;
  try {
    const s = deps.getSettings() || {};

    const self = await deps.checkSelf();
    if (self && self.ok && self.newer && self.deb) {
      const changed = self.latest !== lastSelfTag;
      if (changed || force) {
        lastSelfTag = self.latest;
        if (s.autoUpdateSelf) {
          notify('正在更新 eggy 应用商店', '新版本 v' + self.latest + '，后台下载中');
          const r = await deps.applySelf(self.deb);
          notify(r && r.ok ? '商店已更新到 v' + self.latest : '商店自动更新失败',
            r && r.ok ? '重开应用后生效' : String((r && r.error) || ''));
        } else if (s.notifyUpdates) {
          notify('eggy 应用商店有新版本', 'v' + self.latest + '，点这里打开', () => deps.focus());
        }
      }
    }

    let ups = [];
    if (deps.isLinux()) {
      const r = await deps.checkApps();
      ups = r && r.ok && Array.isArray(r.updates) ? r.updates : [];
      const key = ups.map((u) => u.pkg + '@' + u.version).sort().join(',');
      if (ups.length) {
        if (key !== lastAppsKey || force) {
          lastAppsKey = key;
          if (s.autoUpdateApps) {
            notify('正在更新 ' + ups.length + ' 个应用', '后台安装，完成后会告诉你');
            const rr = await deps.applyApps(ups.map((u) => u.id));
            notify(rr && rr.ok ? '应用更新完成' : '部分应用更新失败',
              rr && rr.ok ? '' : String((rr && rr.error) || ''));
          } else if (s.notifyUpdates) {
            const names = ups.slice(0, 3).map((u) => u.name || u.pkg).join('、');
            notify(ups.length + ' 个应用有新版本', names + (ups.length > 3 ? ' 等' : ''), () => deps.focus());
          }
        }
      } else {
        lastAppsKey = '';
      }
    }

    if (typeof deps.onPush === 'function') deps.onPush({ self, updates: ups });
  } catch (_) {
  } finally {
    running = false;
  }
}

function start(d) {
  deps = d;
  stop();
  timer = setInterval(() => tick(false), 2 * 60 * 60 * 1000);
  kickoff = setTimeout(() => tick(true), 15000);
}

function stop() {
  if (timer) clearInterval(timer);
  if (kickoff) clearTimeout(kickoff);
  timer = null;
  kickoff = null;
}

module.exports = { start, stop, tick, notify };
