'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('linmuse', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  regenerateToken: () => ipcRenderer.invoke('settings:regenerateToken'),
  getAudit: () => ipcRenderer.invoke('audit:get'),
  daemonStatus: () => ipcRenderer.invoke('daemon:status'),
  openMuse: () => ipcRenderer.invoke('window:openMuse'),
  sudoStatus: () => ipcRenderer.invoke('sudo:status'),
  sudoOpen: () => ipcRenderer.invoke('sudo:open'),
  sudoLock: () => ipcRenderer.invoke('sudo:lock')
});
