// Safe bridge between the main process and the UI.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  openDialog: (opts) => ipcRenderer.invoke('open-dialog', opts),
  readPaths: (paths) => ipcRenderer.invoke('read-paths', paths),
  saveDialog: (opts) => ipcRenderer.invoke('save-dialog', opts),
  writeFile: (filePath, data) => ipcRenderer.invoke('write-file', { filePath, data }),
  confirm: (opts) => ipcRenderer.invoke('confirm', opts),
  openImages: () => ipcRenderer.invoke('open-images'),
  chooseFolder: (opts) => ipcRenderer.invoke('choose-folder', opts),
  writeUnique: (dir, name, data) => ipcRenderer.invoke('write-unique', { dir, name, data }),
  certOpen: () => ipcRenderer.invoke('cert-open'),
  certInfo: (p12, password) => ipcRenderer.invoke('cert-info', { p12, password }),
  certCreate: (opts) => ipcRenderer.invoke('cert-create', opts),
  signPdf: (pdf, options) => ipcRenderer.invoke('sign-pdf', { pdf, options }),
  takePendingPaths: () => ipcRenderer.invoke('take-pending-paths'),
  pathForFile: (file) => {
    const p = webUtils.getPathForFile(file);
    if (p) ipcRenderer.sendSync('grant-dropped-path', p);
    return p;
  },
  setTitle: (t) => ipcRenderer.send('set-title', t),
  onMenu: (cb) => ipcRenderer.on('menu', (_e, action) => cb(action)),
  onOpenPaths: (cb) => ipcRenderer.on('open-paths', (_e, paths) => cb(paths)),
});
