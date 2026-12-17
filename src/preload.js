// Jambatan selamat antara proses utama dan antara muka.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  openDialog: (opts) => ipcRenderer.invoke('open-dialog', opts),
  readPaths: (paths) => ipcRenderer.invoke('read-paths', paths),
  saveDialog: (opts) => ipcRenderer.invoke('save-dialog', opts),
  writeFile: (filePath, data) => ipcRenderer.invoke('write-file', { filePath, data }),
  confirm: (opts) => ipcRenderer.invoke('confirm', opts),
  takePendingPaths: () => ipcRenderer.invoke('take-pending-paths'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  setTitle: (t) => ipcRenderer.send('set-title', t),
  onMenu: (cb) => ipcRenderer.on('menu', (_e, action) => cb(action)),
  onOpenPaths: (cb) => ipcRenderer.on('open-paths', (_e, paths) => cb(paths)),
});
