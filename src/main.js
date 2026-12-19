// Electron main process: window, menu, file dialogs, disk access and digital signing.
const { app, BrowserWindow, dialog, ipcMain, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const signing = require('./signing');
const updater = require('./updater');

let win = null;
let pendingPaths = [];

function pdfPathsFromArgv(argv) {
  return argv.slice(1).filter((a) => a.toLowerCase().endsWith('.pdf'));
}

function sendMenu(action) {
  if (win) win.webContents.send('menu', action);
}

function buildMenu() {
  const item = (label, action, accelerator) => ({ label, accelerator, click: () => sendMenu(action) });
  const template = [
    {
      label: 'File',
      submenu: [
        item('Open…', 'open', 'CmdOrCtrl+O'),
        item('Merge PDFs…', 'openMerge', 'CmdOrCtrl+M'),
        item('Images to PDF…', 'imagesToPdf', 'CmdOrCtrl+Shift+N'),
        item('Insert PDF into This Document…', 'insert', 'CmdOrCtrl+Shift+I'),
        { type: 'separator' },
        item('Save', 'save', 'CmdOrCtrl+S'),
        item('Save As…', 'saveAs', 'CmdOrCtrl+Shift+S'),
        item('Extract Pages…', 'extract', 'CmdOrCtrl+E'),
        { type: 'separator' },
        item('Password Protection…', 'password', 'CmdOrCtrl+Shift+P'),
        item('Digitally Sign…', 'digitalSign', 'CmdOrCtrl+Shift+D'),
        { type: 'separator' },
        item('Close Document', 'close', 'CmdOrCtrl+W'),
        { role: 'quit', label: 'Exit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        item('Undo', 'undo', 'CmdOrCtrl+Z'),
        { type: 'separator' },
        { role: 'cut', label: 'Cut' },
        { role: 'copy', label: 'Copy' },
        { role: 'paste', label: 'Paste' },
        { type: 'separator' },
        item('Find…', 'find', 'CmdOrCtrl+F'),
      ],
    },
    {
      label: 'View',
      submenu: [
        item('Zoom In', 'zoomIn', 'CmdOrCtrl+='),
        item('Zoom Out', 'zoomOut', 'CmdOrCtrl+-'),
        item('Fit Width', 'fitWidth', 'CmdOrCtrl+0'),
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Full Screen' },
        { role: 'toggleDevTools', label: 'Developer Tools' },
      ],
    },
    {
      label: 'Pages',
      submenu: [
        item('Organize Pages', 'organize', 'CmdOrCtrl+Shift+O'),
        { type: 'separator' },
        item('Rotate Right', 'rotateRight', 'CmdOrCtrl+R'),
        item('Rotate Left', 'rotateLeft', 'CmdOrCtrl+Shift+R'),
        item('Insert Blank Page', 'blankPage'),
        item('Delete Page', 'deletePage'),
      ],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Check for Updates…', click: () => updater.checkForUpdates(() => win, true) },
        { label: 'F_PDF on GitHub', click: () => shell.openExternal('https://github.com/norfahmimohdyusof/pdf-app') },
        { type: 'separator' },
        {
          label: 'About F_PDF',
          click: () => dialog.showMessageBox(win, { type: 'info', message: `F_PDF ${app.getVersion()}`, detail: 'View, annotate, sign, stamp, merge, organize and protect PDF documents.' }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 900,
    minHeight: 580,
    title: 'F_PDF',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    backgroundColor: '#eef3fb',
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
    if (win.forceClose || win.allowUpdateQuit) return;
    e.preventDefault();
    const dirty = await win.webContents.executeJavaScript('window.__isDirty && window.__isDirty()').catch(() => false);
    if (dirty) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['Quit without saving', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        message: 'You have unsaved changes.',
        detail: 'Are you sure you want to quit?',
      });
      if (response !== 0) return;
    }
    win.forceClose = true;
    win.close();
  });
}

async function readFiles(paths) {
  return Promise.all(paths.map(async (p) => ({ path: p, name: path.basename(p), data: new Uint8Array(await fs.readFile(p)) })));
}

ipcMain.handle('open-dialog', async (_e, { multi = false, title } = {}) => {
  const res = await dialog.showOpenDialog(win, {
    title: title || 'Open PDF',
    properties: multi ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: [{ name: 'PDF Documents', extensions: ['pdf'] }],
  });
  if (res.canceled) return [];
  return readFiles(res.filePaths);
});

ipcMain.handle('read-paths', async (_e, paths) => readFiles(paths));

ipcMain.handle('save-dialog', async (_e, { defaultName, title, ext = 'pdf' } = {}) => {
  const filters = ext === 'p12' ? [{ name: 'Certificate (PKCS#12)', extensions: ['p12', 'pfx'] }] : [{ name: 'PDF Documents', extensions: ['pdf'] }];
  const res = await dialog.showSaveDialog(win, { title: title || 'Save PDF', defaultPath: defaultName || 'document.pdf', filters });
  return res.canceled ? null : res.filePath;
});

ipcMain.handle('write-file', async (_e, { filePath, data }) => {
  await fs.writeFile(filePath, Buffer.from(data));
  return true;
});

ipcMain.handle('confirm', async (_e, { message, detail, buttons }) => {
  const btns = buttons || ['Yes', 'Cancel'];
  const { response } = await dialog.showMessageBox(win, { type: 'question', buttons: btns, defaultId: 0, cancelId: btns.length - 1, message, detail });
  return response;
});

// ---- Images ----
const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'];
ipcMain.handle('open-images', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Choose images',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Images', extensions: IMAGE_EXT }],
  });
  if (res.canceled) return [];
  return readFiles(res.filePaths);
});
ipcMain.handle('choose-folder', async (_e, { title } = {}) => {
  const res = await dialog.showOpenDialog(win, { title: title || 'Choose a folder', properties: ['openDirectory', 'createDirectory'] });
  return res.canceled ? null : res.filePaths[0];
});
/** Write into a folder without overwriting: "name.pdf", then "name (2).pdf", ... Returns the path used. */
ipcMain.handle('write-unique', async (_e, { dir, name, data }) => {
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  for (let n = 1; n < 1000; n++) {
    const p = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    try {
      await fs.writeFile(p, Buffer.from(data), { flag: 'wx' });
      return p;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw new Error('Could not find a free file name.');
});

// ---- Digital signatures ----
ipcMain.handle('cert-open', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Choose your digital ID',
    properties: ['openFile'],
    filters: [{ name: 'Digital ID (PKCS#12)', extensions: ['p12', 'pfx'] }],
  });
  if (res.canceled) return null;
  const p = res.filePaths[0];
  return { path: p, name: path.basename(p), data: new Uint8Array(await fs.readFile(p)) };
});
ipcMain.handle('cert-info', async (_e, { p12, password }) => signing.readCertificateInfo(p12, password));
ipcMain.handle('cert-create', async (_e, opts) => signing.createSelfSignedP12(opts));
ipcMain.handle('sign-pdf', async (_e, { pdf, options }) => signing.signPdf(pdf, options));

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
    updater.startUpdateChecks(() => win);
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
