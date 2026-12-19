// Tracks which files and folders the user has chosen, so the UI can only read and write those.
// A file counts as chosen when it came from an Open/Save dialog, the command line (double-click
// in Explorer) or a drag-and-drop. If the UI were ever compromised by a malicious PDF, it still
// could not read or overwrite other files on the disk.
const path = require('path');

const WRITE_EXT = new Set(['.pdf', '.p12', '.pfx']);

const files = new Set();
const folders = new Set();

function key(p) {
  const r = path.resolve(String(p));
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function grantFile(p) {
  if (typeof p === 'string' && p) files.add(key(p));
}
function grantFolder(p) {
  if (typeof p === 'string' && p) folders.add(key(p));
}

function canRead(p) {
  return typeof p === 'string' && files.has(key(p));
}

/** Writes are allowed to chosen files, plus "<chosen>-pN.pdf" next to a chosen save target (split extract). */
function canWrite(p) {
  if (typeof p !== 'string' || !p) return false;
  if (!WRITE_EXT.has(path.extname(p).toLowerCase())) return false;
  if (files.has(key(p))) return true;
  const m = /^(.*)-p\d+\.pdf$/i.exec(path.resolve(p));
  return !!m && (files.has(key(`${m[1]}.pdf`)) || files.has(key(`${m[1]}.PDF`)));
}

function canWriteInFolder(dir, name) {
  return (
    typeof dir === 'string' &&
    typeof name === 'string' &&
    folders.has(key(dir)) &&
    name === path.basename(name) &&
    name !== '.' &&
    name !== '..' &&
    WRITE_EXT.has(path.extname(name).toLowerCase())
  );
}

module.exports = { grantFile, grantFolder, canRead, canWrite, canWriteInFolder };
