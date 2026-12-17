const { contextBridge } = require('electron');

// Read-only metadata only. No IPC bridge to filesystem, shell, or network.
contextBridge.exposeInMainWorld('cocoDesktop', Object.freeze({
  isElectron: true,
  platform: process.platform,
  appVersion: '0.1.0',
}));
