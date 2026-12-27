'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// ---- 界面侧的日志转发 ----
// 主进程带 --debug-dl 启动时才会打开，平时一问一答，不额外占东西。
let logOn = false;
try {
  logOn = ipcRenderer.sendSync('log:enabled') === true;
} catch (_) {
  logOn = false;
}
if (logOn) {
  const flat = (v) => {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return v.stack || v.message;
    try {
      return JSON.stringify(v);
    } catch (_) {
      return String(v);
    }
  };
  const send = (level, args) => {
    try {
      ipcRenderer.send('log:renderer', level, Array.prototype.map.call(args, flat).join(' '));
    } catch (_) {}
  };
  // 注意：console 在两个 world 里是各自的对象，preload 改不动页面的 console，
  // 页面的 console 由主进程监听 webContents 的 console-message 收；
  // 这里只管页面冒上来的未捕获异常/未处理的 Promise。
  window.addEventListener('error', (ev) => {
    send('ERROR', [`未捕获错误：${ev.message || ''} @${ev.filename || ''}:${ev.lineno || 0}`]);
  });
  window.addEventListener('unhandledrejection', (ev) => {
    send('ERROR', [`未处理的 Promise 拒绝：${flat(ev.reason)}`]);
  });
}

contextBridge.exposeInMainWorld('api', {
  debugLog: logOn,
  loadData: () => ipcRenderer.invoke('data:load'),
  envInfo: () => ipcRenderer.invoke('env:info'),

  probe: () => ipcRenderer.invoke('sys:probe'),
  tools: () => ipcRenderer.invoke('sys:tools'),
  checkEnv: () => ipcRenderer.invoke('sys:checkEnv'),
  ensureDeps: (pkgs) => ipcRenderer.invoke('sys:ensureDeps', pkgs),
  moduleStatus: () => ipcRenderer.invoke('module:status'),  moduleInstall: () => ipcRenderer.invoke('module:install'),
  moduleInstallZip: (zipPath) => ipcRenderer.invoke('module:installZip', zipPath),
  modulePickZip: () => ipcRenderer.invoke('module:pickZip'),
  moduleUninstall: () => ipcRenderer.invoke('module:uninstall'),
  install: (item) => ipcRenderer.invoke('sys:install', item),
  launch: (item) => ipcRenderer.invoke('app:launch', item),
  uninstall: (item) => ipcRenderer.invoke('sys:uninstall', item),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  installUpdate: (url) => ipcRenderer.invoke('update:install', url),
  listUpdates: () => ipcRenderer.invoke('apps:updates'),
  updateApps: (ids) => ipcRenderer.invoke('apps:update', ids),
  cancel: () => ipcRenderer.send('sys:cancel'),

  catalogStatus: () => ipcRenderer.invoke('catalog:status'),
  catalogList: () => ipcRenderer.invoke('catalog:list'),
  catalogSync: (opts) => ipcRenderer.invoke('catalog:sync', opts),
  catalogCancel: () => ipcRenderer.send('catalog:cancel'),
  onCatalogProgress: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('catalog:progress', handler);
    return () => ipcRenderer.removeListener('catalog:progress', handler);
  },
  onCatalogRefreshed: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('catalog:refreshed', handler);
    return () => ipcRenderer.removeListener('catalog:refreshed', handler);
  },
  // 后台驻留进程推上来的更新结果
  onUpdatesPush: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('updates:push', handler);
    return () => ipcRenderer.removeListener('updates:push', handler);
  },

  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsSet: (patch) => ipcRenderer.invoke('settings:set', patch),
  themeSync: () => ipcRenderer.sendSync('settings:theme-sync'),

  translate: (text, isHtml) => ipcRenderer.invoke('translate:text', text, isHtml),

  // 可选组件：本地翻译那一套库和模型不随主包走
  componentStatus: () => ipcRenderer.invoke('component:status'),
  componentInstall: (id) => ipcRenderer.invoke('component:install', id),
  componentRemove: (id) => ipcRenderer.invoke('component:remove', id),
  onComponentProgress: (fn) => {
    const handler = (_e, p) => fn(p);
    ipcRenderer.on('comp:progress', handler);
    return () => ipcRenderer.removeListener('comp:progress', handler);
  },
  warpRun: (cmd) => ipcRenderer.invoke('warp:run', cmd),
  warpInstall: () => ipcRenderer.invoke('warp:install'),
  warpPort: (port) => ipcRenderer.invoke('warp:port', port),
  warpDetect: () => ipcRenderer.invoke('warp:detect'),
  warpStatus: () => ipcRenderer.invoke('warp:status'),
  warpRegister: () => ipcRenderer.invoke('warp:register'),
  warpVersion: () => ipcRenderer.invoke('warp:version'),
  warpProxyOn: (port) => ipcRenderer.invoke('warp:proxyOn', port),
  warpProxyOff: () => ipcRenderer.invoke('warp:proxyOff'),

  onInstallLog: (cb) => {
    const handler = (_e, text) => cb(text);
    ipcRenderer.on('install:log', handler);
    return () => ipcRenderer.removeListener('install:log', handler);
  },
  onInstallDone: (cb) => {
    const handler = (_e, result) => cb(result);
    ipcRenderer.on('install:done', handler);
    return () => ipcRenderer.removeListener('install:done', handler);
  },

  openExternal: (url) => ipcRenderer.send('shell:open', url),
  copy: (text) => ipcRenderer.send('clipboard:write', text),

  minimize: () => ipcRenderer.send('win:minimize'),
  toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  close: () => ipcRenderer.send('win:close')
});
