// Proses utama Electron: tetingkap, menu, dialog fail dan akses cakera.
const { app, BrowserWindow, dialog, ipcMain, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs/promises');

let win = null;
let pendingPaths = [];

function pdfPathsFromArgv(argv) {
  return argv.slice(1).filter((a) => a.toLowerCase().endsWith('.pdf'));
}

function sendMenu(action) {
  if (win) win.webContents.send('menu', action);
}

function buildMenu() {
  const template = [
    {
      label: 'Fail',
      submenu: [
        { label: 'Buka…', accelerator: 'CmdOrCtrl+O', click: () => sendMenu('open') },
        { label: 'Gabung PDF ke dokumen ini…', accelerator: 'CmdOrCtrl+Shift+I', click: () => sendMenu('insert') },
        { type: 'separator' },
        { label: 'Simpan', accelerator: 'CmdOrCtrl+S', click: () => sendMenu('save') },
        { label: 'Simpan Sebagai…', accelerator: 'CmdOrCtrl+Shift+S', click: () => sendMenu('saveAs') },
        { label: 'Ekstrak Halaman…', accelerator: 'CmdOrCtrl+E', click: () => sendMenu('extract') },
        { type: 'separator' },
        { label: 'Tutup Dokumen', accelerator: 'CmdOrCtrl+W', click: () => sendMenu('close') },
        { role: 'quit', label: 'Keluar' },
      ],
    },
    {
      label: 'Sunting',
      submenu: [
        { label: 'Buat Asal', accelerator: 'CmdOrCtrl+Z', click: () => sendMenu('undo') },
        { type: 'separator' },
        { role: 'cut', label: 'Potong' },
        { role: 'copy', label: 'Salin' },
        { role: 'paste', label: 'Tampal' },
        { type: 'separator' },
        { label: 'Cari…', accelerator: 'CmdOrCtrl+F', click: () => sendMenu('find') },
      ],
    },
    {
      label: 'Paparan',
      submenu: [
        { label: 'Zum Masuk', accelerator: 'CmdOrCtrl+=', click: () => sendMenu('zoomIn') },
        { label: 'Zum Keluar', accelerator: 'CmdOrCtrl+-', click: () => sendMenu('zoomOut') },
        { label: 'Muat Lebar', accelerator: 'CmdOrCtrl+0', click: () => sendMenu('fitWidth') },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Skrin Penuh' },
        { role: 'toggleDevTools', label: 'Alat Pembangun' },
      ],
    },
    {
      label: 'Halaman',
      submenu: [
        { label: 'Putar Kanan', accelerator: 'CmdOrCtrl+R', click: () => sendMenu('rotateRight') },
        { label: 'Putar Kiri', accelerator: 'CmdOrCtrl+Shift+R', click: () => sendMenu('rotateLeft') },
        { label: 'Padam Halaman', click: () => sendMenu('deletePage') },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 820,
    minHeight: 560,
    title: 'Helaian PDF',
    backgroundColor: '#eef1f4',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('close', async (e) => {
    if (win.forceClose) return;
    e.preventDefault();
    const dirty = await win.webContents.executeJavaScript('window.__isDirty && window.__isDirty()').catch(() => false);
    if (dirty) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['Keluar tanpa simpan', 'Batal'],
        defaultId: 1,
        cancelId: 1,
        message: 'Ada perubahan yang belum disimpan.',
        detail: 'Adakah anda pasti mahu keluar?',
      });
      if (response !== 0) return;
    }
    win.forceClose = true;
    win.close();
  });
}

async function readFiles(paths) {
  return Promise.all(
    paths.map(async (p) => ({ path: p, name: path.basename(p), data: new Uint8Array(await fs.readFile(p)) }))
  );
}

ipcMain.handle('open-dialog', async (_e, { multi = false, title } = {}) => {
  const res = await dialog.showOpenDialog(win, {
    title: title || 'Buka PDF',
    properties: multi ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: [{ name: 'Dokumen PDF', extensions: ['pdf'] }],
  });
  if (res.canceled) return [];
  return readFiles(res.filePaths);
});

ipcMain.handle('read-paths', async (_e, paths) => readFiles(paths));

ipcMain.handle('save-dialog', async (_e, { defaultName } = {}) => {
  const res = await dialog.showSaveDialog(win, {
    title: 'Simpan PDF',
    defaultPath: defaultName || 'dokumen.pdf',
    filters: [{ name: 'Dokumen PDF', extensions: ['pdf'] }],
  });
  return res.canceled ? null : res.filePath;
});

ipcMain.handle('write-file', async (_e, { filePath, data }) => {
  await fs.writeFile(filePath, Buffer.from(data));
  return true;
});

ipcMain.handle('confirm', async (_e, { message, detail, buttons }) => {
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: buttons || ['Ya', 'Batal'],
    defaultId: 0,
    cancelId: (buttons || ['Ya', 'Batal']).length - 1,
    message,
    detail,
  });
  return response;
});

ipcMain.handle('take-pending-paths', () => {
  const p = pendingPaths;
  pendingPaths = [];
  return p;
});

ipcMain.on('set-title', (_e, title) => {
  if (win) win.setTitle(title);
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const paths = pdfPathsFromArgv(argv);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
      if (paths.length) win.webContents.send('open-paths', paths);
    }
  });

  app.whenReady().then(() => {
    pendingPaths = pdfPathsFromArgv(process.argv);
    buildMenu();
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
