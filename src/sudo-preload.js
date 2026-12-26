'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('linmuseSudo', {
  info: () => ipcRenderer.invoke('sudo:info'),
  unlock: (password) => ipcRenderer.invoke('sudo:unlock', password),
  skip: () => ipcRenderer.invoke('sudo:skip')
});
