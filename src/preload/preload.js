'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  loadData: () => ipcRenderer.invoke('data:load'),
  envInfo: () => ipcRenderer.invoke('env:info'),

  probe: () => ipcRenderer.invoke('sys:probe'),
  tools: () => ipcRenderer.invoke('sys:tools'),
  install: (item) => ipcRenderer.invoke('sys:install', item),
  uninstall: (item) => ipcRenderer.invoke('sys:uninstall', item),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  installUpdate: (url) => ipcRenderer.invoke('update:install', url),
  listUpdates: () => ipcRenderer.invoke('apps:updates'),
  updateApps: (ids) => ipcRenderer.invoke('apps:update', ids),
  openExternal: (url) => ipcRenderer.send('shell:open-external', url),
  cancel: () => ipcRenderer.send('sys:cancel'),

  remotes: () => ipcRenderer.invoke('flatpak:remotes'),
  setRemote: (url) => ipcRenderer.invoke('flatpak:set-remote', url),
  probeRepo: (url) => ipcRenderer.invoke('net:probe', url),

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

  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsSet: (patch) => ipcRenderer.invoke('settings:set', patch),
  themeSync: () => ipcRenderer.sendSync('settings:theme-sync'),

  translate: (text, isHtml) => ipcRenderer.invoke('translate:text', text, isHtml),
  warpRun: (cmd) => ipcRenderer.invoke('warp:run', cmd),
  warpInstall: () => ipcRenderer.invoke('warp:install'),
  warpPort: (port) => ipcRenderer.invoke('warp:port', port),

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
