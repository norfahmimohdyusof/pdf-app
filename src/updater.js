// Update checks.
// - Installed app (NSIS): electron-updater downloads updates from GitHub Releases in the background
//   and offers to restart when ready.
// - Portable exe: cannot replace itself, so it checks the latest GitHub release and offers a download link.
const { app, dialog, shell, net } = require('electron');
const { autoUpdater } = require('electron-updater');

const REPO = 'norfahmimohdyusof/pdf-app';
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

function isPortable() {
  return !!process.env.PORTABLE_EXECUTABLE_FILE;
}

/** Compare "1.2.3" style versions. Returns 1 if a > b, -1 if a < b, 0 if equal. */
function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

async function latestRelease() {
  const res = await net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'F_PDF-updater' },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return res.json();
}

/** Only ever open this repository's release pages, never a URL taken blindly from the network. */
function releasePageUrl(rel) {
  const base = `https://github.com/${REPO}/releases`;
  const url = String(rel.html_url || '');
  if (url.startsWith(`${base}/`)) return url;
  return `${base}/latest`;
}

async function checkPortable(win, manual) {
  try {
    const rel = await latestRelease();
    if (rel && compareVersions(rel.tag_name, app.getVersion()) > 0) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'info',
        buttons: ['Download', 'Later'],
        defaultId: 0,
        cancelId: 1,
        message: `F_PDF ${rel.tag_name.replace(/^v/, '')} is available`,
        detail: `You have version ${app.getVersion()}. Download the new version from GitHub?`,
      });
      if (response === 0) shell.openExternal(releasePageUrl(rel));
    } else if (manual) {
      dialog.showMessageBox(win, { type: 'info', message: 'You have the latest version.', detail: `F_PDF ${app.getVersion()}` });
    }
  } catch (err) {
    if (manual) dialog.showMessageBox(win, { type: 'warning', message: 'Could not check for updates.', detail: err.message });
  }
}

let manualCheck = false;
let initialised = false;
function initAutoUpdater(getWin) {
  if (initialised) return;
  initialised = true;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-not-available', () => {
    if (manualCheck) dialog.showMessageBox(getWin(), { type: 'info', message: 'You have the latest version.', detail: `F_PDF ${app.getVersion()}` });
    manualCheck = false;
  });
  autoUpdater.on('update-available', (info) => {
    if (manualCheck) dialog.showMessageBox(getWin(), { type: 'info', message: `Downloading F_PDF ${info.version}…`, detail: 'You will be asked to restart when it is ready.' });
    manualCheck = false;
  });
  autoUpdater.on('update-downloaded', async (info) => {
    const win = getWin();
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
      message: `F_PDF ${info.version} is ready to install`,
      detail: 'Restart to update now, or it will be installed the next time you close the app.',
    });
    if (response === 0) {
      if (win) win.allowUpdateQuit = true;
      autoUpdater.quitAndInstall();
    }
  });
  autoUpdater.on('error', (err) => {
    if (manualCheck) dialog.showMessageBox(getWin(), { type: 'warning', message: 'Could not check for updates.', detail: String(err && err.message ? err.message : err) });
    manualCheck = false;
  });
}

/** Check for updates. `manual` shows a message even when there is nothing new. */
function checkForUpdates(getWin, manual = false) {
  if (!app.isPackaged) {
    if (manual) dialog.showMessageBox(getWin(), { type: 'info', message: 'Updates are only available in the installed app.' });
    return;
  }
  if (isPortable()) return checkPortable(getWin(), manual);
  initAutoUpdater(getWin);
  manualCheck = manual;
  autoUpdater.checkForUpdates().catch(() => {});
}

function startUpdateChecks(getWin) {
  setTimeout(() => checkForUpdates(getWin), 10 * 1000);
  setInterval(() => checkForUpdates(getWin), CHECK_EVERY_MS);
}

module.exports = { startUpdateChecks, checkForUpdates, compareVersions };
