// Helaian PDF — main UI.
import * as pdfjsLib from '../../node_modules/pdfjs-dist/build/pdf.mjs';
import * as PDFLib from '../../node_modules/@cantoo/pdf-lib/dist/pdf-lib.esm.js';
import { createOps, parsePageRange } from './pdf-ops.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('../../node_modules/pdfjs-dist/build/pdf.worker.mjs', import.meta.url).href;
const PDFJS_OPTS = {
  cMapUrl: new URL('../../node_modules/pdfjs-dist/cmaps/', import.meta.url).href,
  cMapPacked: true,
  standardFontDataUrl: new URL('../../node_modules/pdfjs-dist/standard_fonts/', import.meta.url).href,
  isEvalSupported: false,
};

const ops = createOps(PDFLib);
const api = window.api;
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const TOOL_COLORS = { highlight: '#ffd54a', text: '#111111', ink: '#1e3a8a' };
const SIG_KEY = 'helaian.signature';
const STAMPS_KEY = 'helaian.customStamps';
let nextPageId = 1;

const state = {
  filePath: null,
  fileName: '',
  dirty: false,
  doc: null, // PDFDocument (pdf-lib) — source of truth for structure
  bytes: null, // current document bytes (without annotations)
  pages: [], // [{ id, annots: [] }] parallel to the document pages
  pdf: null, // pdf.js document used for rendering
  views: [], // [{ page, el, canvas, overlay, viewport, rendered, task }]
  scale: 1,
  zoomMode: 'fit',
  current: 0,
  tool: 'select',
  selected: null, // { page, index }
  history: [],
  search: { query: '', hits: [], pos: -1 },
  security: null, // { userPassword, ownerPassword, permissions } applied on save
  stamp: null, // { dataUrl, width } chosen stamp
  digitalId: null, // { name, data } selected .p12 for this session
  pendingDigitalSign: null,
};

window.__isDirty = () => state.dirty;

// ---------- Helpers ----------
let toastTimer = null;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = isError ? 'error' : '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), isError ? 6000 : 3200);
}
function setStatus(msg) {
  $('#status').textContent = msg || '';
}
async function guard(fn) {
  try {
    await fn();
  } catch (err) {
    console.error(err);
    const msg = err && err.message ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err);
    toast(msg, true);
  }
}
function updateTitle() {
  const name = state.fileName || 'No document';
  api.setTitle(`${state.dirty ? '• ' : ''}${name} — Helaian PDF`);
  $('#fileName').textContent = state.doc ? `${state.fileName}${state.dirty ? ' (unsaved)' : ''}` : '';
  $('#secBadge').classList.toggle('hidden', !(state.doc && state.security));
}
function markDirty() {
  state.dirty = true;
  updateTitle();
}
function updateEnabled() {
  const has = !!state.doc;
  $$('.needs-doc').forEach((el) => (el.disabled = !has));
  $$('.needs-doc-inline').forEach((el) => (el.style.visibility = has ? 'visible' : 'hidden'));
  $('#welcome').classList.toggle('hidden', has);
}
function baseName(name) {
  return (name || 'document').replace(/\.pdf$/i, '');
}
function annotsList() {
  return state.pages.map((p) => p.annots);
}
function newPageEntries(n) {
  return Array.from({ length: n }, () => ({ id: nextPageId++, annots: [] }));
}

// ---------- Modals ----------
function openModal(id) {
  $(id).classList.remove('hidden');
}
function closeModal(id) {
  $(id).classList.add('hidden');
}
function anyModalOpen() {
  return $$('.modal').some((m) => !m.classList.contains('hidden'));
}
$$('[data-modal-cancel]').forEach((b) => b.addEventListener('click', () => b.closest('.modal').classList.add('hidden')));

// ---------- Undo ----------
function pushHistory() {
  state.history.push({ bytes: state.bytes, pages: structuredClone(state.pages) });
  if (state.history.length > 40) state.history.shift();
}
async function undo() {
  const ae = document.activeElement;
  if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) {
    document.execCommand('undo');
    return;
  }
  const h = state.history.pop();
  if (!h) return toast('Nothing to undo.');
  state.selected = null;
  const structural = h.bytes !== state.bytes;
  state.pages = h.pages;
  if (structural) {
    state.bytes = h.bytes;
    state.doc = await ops.load(h.bytes);
    await refresh();
  } else {
    renderAllOverlays();
  }
  markDirty();
}

// ---------- Opening documents ----------
async function confirmDiscard() {
  if (!state.dirty) return true;
  const r = await api.confirm({ message: 'You have unsaved changes.', detail: 'Discard them and continue?', buttons: ['Discard changes', 'Cancel'] });
  return r === 0;
}

/** Ask for a password until it opens the file or the user cancels. Resolves to { doc, password } or null. */
function askPassword(fileName, bytes) {
  return new Promise((resolve) => {
    const input = $('#pwOpenInput');
    $('#pwOpenName').textContent = `"${fileName}" is password protected.`;
    $('#pwOpenError').classList.add('hidden');
    input.value = '';
    openModal('#pwOpenModal');
    setTimeout(() => input.focus(), 0);
    const done = (doc, pw) => {
      closeModal('#pwOpenModal');
      $('#pwOpenGo').onclick = null;
      $('#pwOpenCancel').onclick = null;
      input.onkeydown = null;
      resolve(doc ? { doc, password: pw } : null);
    };
    const tryOpen = async () => {
      try {
        const doc = await ops.load(bytes, input.value);
        done(doc, input.value);
      } catch {
        $('#pwOpenError').classList.remove('hidden');
        input.select();
      }
    };
    $('#pwOpenGo').onclick = tryOpen;
    $('#pwOpenCancel').onclick = () => done(null);
    input.onkeydown = (e) => {
      if (e.key === 'Enter') tryOpen();
      if (e.key === 'Escape') done(null);
    };
  });
}

/**
 * Turn raw file bytes into an editable, unencrypted document.
 * Returns { doc, bytes, security } or null if the user cancelled.
 */
async function decryptIfNeeded(bytes, fileName) {
  const doc = await ops.load(bytes);
  if (!doc.isEncrypted) return { doc, bytes, security: null };
  let open = await ops.tryEmptyPassword(bytes);
  let password = '';
  if (!open) {
    const res = await askPassword(fileName, bytes);
    if (!res) return null;
    open = res.doc;
    password = res.password;
  }
  const plain = await open.save();
  return { doc: await ops.load(plain), bytes: plain, security: password ? { userPassword: password, ownerPassword: password } : null };
}

async function loadDocument(bytes, filePath, fileName, { dirty = false } = {}) {
  const opened = await decryptIfNeeded(bytes, fileName);
  if (!opened) return false;
  state.doc = opened.doc;
  state.bytes = opened.bytes;
  state.security = opened.security;
  state.filePath = filePath;
  state.fileName = fileName;
  state.pages = newPageEntries(opened.doc.getPageCount());
  state.history = [];
  state.selected = null;
  state.current = 0;
  state.search = { query: '', hits: [], pos: -1 };
  $('#search').value = '';
  state.dirty = dirty;
  closeOrganizer();
  await refresh({ resetScroll: true });
  updateTitle();
  if (opened.security) toast('Opened with password. It will be saved with the same password (change it under Protect).');
  return true;
}

async function openFiles(files) {
  if (!files.length) return;
  if (!(await confirmDiscard())) return;
  if (files.length === 1) {
    if (await loadDocument(files[0].data, files[0].path, files[0].name)) toast(`Opened ${files[0].name}`);
  } else {
    await mergeFiles(files);
  }
}

async function mergeFiles(files) {
  const plain = [];
  for (const f of files) {
    const opened = await decryptIfNeeded(f.data, f.name);
    if (!opened) return;
    plain.push(opened.bytes);
  }
  const merged = await ops.mergeAll(plain);
  const bytes = await merged.save();
  await loadDocument(bytes, null, 'Merged.pdf', { dirty: true });
  toast(`Merged ${files.length} files into ${merged.getPageCount()} pages. Remember to save.`);
}

async function closeDocument() {
  if (!(await confirmDiscard())) return;
  if (state.pdf) state.pdf.loadingTask.destroy();
  Object.assign(state, { doc: null, bytes: null, pdf: null, pages: [], views: [], filePath: null, fileName: '', dirty: false, history: [], selected: null, security: null });
  closeOrganizer();
  $('#pages').innerHTML = '';
  $('#thumbs').innerHTML = '';
  $('#formPanel').innerHTML = '';
  updateEnabled();
  updateTitle();
}

/** Persist structural changes in state.doc into state.bytes and re-render. */
async function commitDoc() {
  state.bytes = await state.doc.save();
  markDirty();
  await refresh();
}

// ---------- Page rendering ----------
const pageObserver = new IntersectionObserver(
  (entries) => {
    for (const e of entries) if (e.isIntersecting) renderPage(Number(e.target.dataset.index));
  },
  { root: $('#viewer'), rootMargin: '600px 0px' }
);
const thumbObserver = new IntersectionObserver(
  (entries) => {
    for (const e of entries) if (e.isIntersecting) renderThumbInto(e.target);
  },
  { root: $('#thumbs'), rootMargin: '300px 0px' }
);

async function refresh({ resetScroll = false } = {}) {
  const viewer = $('#viewer');
  const keepPage = Math.max(0, Math.min(state.current, state.pages.length - 1));
  if (state.pdf) state.pdf.loadingTask.destroy();
  state.pdf = await pdfjsLib.getDocument({ ...PDFJS_OPTS, data: state.bytes.slice() }).promise;
  const pdfPages = [];
  for (let i = 1; i <= state.pdf.numPages; i++) pdfPages.push(await state.pdf.getPage(i));

  if (state.zoomMode === 'fit') state.scale = fitScale(pdfPages);
  pageObserver.disconnect();
  thumbObserver.disconnect();
  const container = $('#pages');
  container.innerHTML = '';
  state.views = pdfPages.map((page, i) => {
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.index = i;
    const canvas = document.createElement('canvas');
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.dataset.index = i;
    el.append(canvas, overlay);
    container.append(el);
    const view = { page, el, canvas, overlay, viewport: null, rendered: false, task: null };
    sizeView(view);
    pageObserver.observe(el);
    return view;
  });
  buildThumbs();
  renderAllOverlays();
  renderFormPanel();
  updateEnabled();
  $('#pageCount').textContent = state.views.length;
  $('#pageInput').max = state.views.length;
  syncZoomSelect();
  if (resetScroll) viewer.scrollTop = 0;
  else scrollToPage(keepPage, false);
  setCurrent(resetScroll ? 0 : keepPage);
  if (isOrganizing()) buildOrganizer();
}

function fitScale(pages) {
  const maxW = Math.max(...pages.map((p) => p.getViewport({ scale: 1 }).width));
  const avail = ($('#viewer').clientWidth || 900) - 60;
  return Math.max(0.25, Math.min(4, avail / maxW));
}

function sizeView(view) {
  view.viewport = view.page.getViewport({ scale: state.scale });
  view.el.style.width = `${Math.floor(view.viewport.width)}px`;
  view.el.style.height = `${Math.floor(view.viewport.height)}px`;
}

async function renderPage(i) {
  const view = state.views[i];
  if (!view || view.rendered) return;
  view.rendered = true;
  const dpr = window.devicePixelRatio || 1;
  const vp = view.viewport;
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width * dpr);
  canvas.height = Math.floor(vp.height * dpr);
  if (view.task) view.task.cancel();
  view.task = view.page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null });
  try {
    await view.task.promise;
    view.canvas.replaceWith(canvas);
    view.canvas = canvas;
  } catch (err) {
    if (err && err.name !== 'RenderingCancelledException') console.error(err);
    view.rendered = false;
  } finally {
    view.task = null;
  }
}

function setZoom(scale, mode = 'custom') {
  if (!state.doc) return;
  const viewer = $('#viewer');
  const ratio = viewer.scrollTop / Math.max(1, viewer.scrollHeight);
  state.zoomMode = mode;
  state.scale = mode === 'fit' ? fitScale(state.views.map((v) => v.page)) : Math.max(0.25, Math.min(4, scale));
  for (const v of state.views) {
    if (v.task) v.task.cancel();
    v.rendered = false;
    sizeView(v);
  }
  renderAllOverlays();
  viewer.scrollTop = ratio * viewer.scrollHeight;
  pageObserver.disconnect();
  state.views.forEach((v) => pageObserver.observe(v.el));
  syncZoomSelect();
}
function syncZoomSelect() {
  const sel = $('#zoom');
  const val = state.zoomMode === 'fit' ? 'fit' : String(state.scale);
  if (![...sel.options].some((o) => o.value === val)) {
    [...sel.options].filter((o) => o.dataset.custom).forEach((o) => o.remove());
    const o = new Option(`${Math.round(state.scale * 100)}%`, val);
    o.dataset.custom = '1';
    sel.add(o);
  }
  sel.value = val;
}
function zoomStep(dir) {
  const steps = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
  const cur = state.scale;
  const next = dir > 0 ? steps.find((s) => s > cur + 0.01) : [...steps].reverse().find((s) => s < cur - 0.01);
  if (next) setZoom(next);
}

function scrollToPage(i, smooth = true) {
  const v = state.views[i];
  if (!v) return;
  $('#viewer').scrollTo({ top: v.el.offsetTop - 12, behavior: smooth ? 'smooth' : 'auto' });
}
function setCurrent(i) {
  if (i < 0 || i >= state.views.length) return;
  state.current = i;
  $('#pageInput').value = i + 1;
  $$('.thumb').forEach((t) => t.classList.toggle('current', Number(t.dataset.index) === i));
  const cur = $(`.thumb[data-index="${i}"]`);
  if (cur) {
    const panel = $('#thumbs');
    if (cur.offsetTop < panel.scrollTop || cur.offsetTop + cur.offsetHeight > panel.scrollTop + panel.clientHeight) panel.scrollTop = cur.offsetTop - 10;
  }
}
$('#viewer').addEventListener('scroll', () => {
  if (!state.views.length) return;
  const viewer = $('#viewer');
  const mid = viewer.scrollTop + viewer.clientHeight / 3;
  let idx = 0;
  for (let i = 0; i < state.views.length; i++) {
    if (state.views[i].el.offsetTop <= mid) idx = i;
    else break;
  }
  if (idx !== state.current) setCurrent(idx);
});

// ---------- Thumbnails (sidebar) ----------
let dragFrom = null;
function makeThumbCanvas(view, box) {
  const vp = view.page.getViewport({ scale: 1 });
  const s = box / Math.max(vp.width, vp.height);
  const c = document.createElement('canvas');
  c.width = Math.floor(vp.width * s);
  c.height = Math.floor(vp.height * s);
  return c;
}
async function renderThumbInto(el) {
  const v = state.views[Number(el.dataset.index)];
  if (!v || el.dataset.done) return;
  el.dataset.done = '1';
  const c = el.querySelector('canvas');
  const vp1 = v.page.getViewport({ scale: 1 });
  const vp = v.page.getViewport({ scale: c.width / vp1.width });
  try {
    await v.page.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp }).promise;
  } catch {
    delete el.dataset.done;
  }
}
function buildThumbs() {
  const panel = $('#thumbs');
  panel.innerHTML = '';
  state.views.forEach((v, i) => {
    const t = document.createElement('div');
    t.className = 'thumb';
    t.dataset.index = i;
    t.draggable = true;
    const num = document.createElement('div');
    num.className = 'num';
    num.textContent = i + 1;
    t.append(makeThumbCanvas(v, 130), num);
    t.addEventListener('click', () => {
      setCurrent(i);
      scrollToPage(i);
    });
    t.addEventListener('dragstart', (e) => {
      dragFrom = i;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/x-page', String(i));
    });
    t.addEventListener('dragover', (e) => {
      if (dragFrom === null) return;
      e.preventDefault();
      t.classList.add('drop-target');
    });
    t.addEventListener('dragleave', () => t.classList.remove('drop-target'));
    t.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      t.classList.remove('drop-target');
      const from = dragFrom;
      dragFrom = null;
      if (from !== null && from !== i) guard(() => movePage(from, i));
    });
    t.addEventListener('dragend', () => (dragFrom = null));
    panel.append(t);
    thumbObserver.observe(t);
  });
}

// ---------- Page operations ----------
async function rotatePages(indices, delta) {
  pushHistory();
  indices.forEach((i) => ops.rotatePage(state.doc, i, delta));
  await commitDoc();
}
async function deletePages(indices) {
  const uniq = [...new Set(indices)].sort((a, b) => b - a);
  if (uniq.length >= state.pages.length) return toast('A document must keep at least one page.', true);
  const label = uniq.length === 1 ? `page ${uniq[0] + 1}` : `${uniq.length} pages`;
  const r = await api.confirm({ message: `Delete ${label}?`, buttons: ['Delete', 'Cancel'] });
  if (r !== 0) return;
  pushHistory();
  uniq.forEach((i) => {
    ops.removePage(state.doc, i);
    state.pages.splice(i, 1);
  });
  state.selected = null;
  await commitDoc();
}
async function movePage(from, to) {
  pushHistory();
  ops.movePage(state.doc, from, to);
  const [p] = state.pages.splice(from, 1);
  state.pages.splice(to, 0, p);
  state.current = to;
  state.selected = null;
  await commitDoc();
  toast(`Moved page ${from + 1} to position ${to + 1}.`);
}
async function insertBlank(at) {
  pushHistory();
  ops.insertBlankPage(state.doc, at);
  state.pages.splice(at, 0, ...newPageEntries(1));
  await commitDoc();
  toast(`Blank page inserted as page ${at + 1}.`);
}
async function insertPdfAt(at) {
  const files = await api.openDialog({ multi: true, title: 'Choose PDFs to insert' });
  if (!files.length) return;
  const plain = [];
  for (const f of files) {
    const opened = await decryptIfNeeded(f.data, f.name);
    if (!opened) return;
    plain.push(opened.bytes);
  }
  pushHistory();
  let pos = at;
  let total = 0;
  for (const bytes of plain) {
    const n = await ops.insertDocument(state.doc, bytes, pos);
    state.pages.splice(pos, 0, ...newPageEntries(n));
    pos += n;
    total += n;
  }
  await commitDoc();
  toast(`Inserted ${total} page${total === 1 ? '' : 's'} at position ${at + 1}.`);
}

async function saveExtracted(indices, { split = false } = {}) {
  const full = await ops.load(await ops.buildOutput(state.bytes, annotsList()));
  const target = await api.saveDialog({ defaultName: `${baseName(state.fileName)}-extract.pdf` });
  if (!target) return false;
  if (split) {
    const base = target.replace(/\.pdf$/i, '');
    for (const i of indices) {
      const out = await ops.extractPages(full, [i]);
      await api.writeFile(`${base}-p${i + 1}.pdf`, await out.save());
    }
    toast(`Saved ${indices.length} files (${base}-pN.pdf).`);
  } else {
    const out = await ops.extractPages(full, indices);
    await api.writeFile(target, await out.save());
    toast(`Extracted ${indices.length} page${indices.length === 1 ? '' : 's'}.`);
  }
  return true;
}

function openExtract() {
  $('#extractRange').value = String(state.current + 1);
  $('#extractSplit').checked = false;
  $('#extractRemove').checked = false;
  openModal('#extractModal');
  $('#extractRange').focus();
  $('#extractRange').select();
}
async function doExtract() {
  const indices = parsePageRange($('#extractRange').value, state.pages.length);
  const remove = $('#extractRemove').checked;
  if (remove && new Set(indices).size >= state.pages.length) throw new Error('You cannot remove every page from the current document.');
  closeModal('#extractModal');
  if (!(await saveExtracted(indices, { split: $('#extractSplit').checked }))) return;
  if (remove) {
    pushHistory();
    [...new Set(indices)].sort((a, b) => b - a).forEach((i) => {
      ops.removePage(state.doc, i);
      state.pages.splice(i, 1);
    });
    state.selected = null;
    await commitDoc();
  }
}
$('#extractGo').addEventListener('click', () => guard(doExtract));
$('#extractRange').addEventListener('keydown', (e) => e.key === 'Enter' && guard(doExtract));

// ---------- Organize pages ----------
const org = { selected: new Set(), anchor: null, dragFrom: null };
const orgObserver = new IntersectionObserver(
  (entries) => {
    for (const e of entries) if (e.isIntersecting) renderThumbInto(e.target);
  },
  { root: $('#orgGrid'), rootMargin: '400px 0px' }
);
function isOrganizing() {
  return document.body.classList.contains('organizing');
}
function openOrganizer() {
  if (!state.doc) return;
  commitActiveEditor();
  document.body.classList.add('organizing');
  $('#organizer').classList.remove('hidden');
  org.selected = new Set([state.current]);
  org.anchor = state.current;
  buildOrganizer();
}
function closeOrganizer() {
  if (!isOrganizing()) return;
  document.body.classList.remove('organizing');
  $('#organizer').classList.add('hidden');
  if (state.views.length) setTimeout(() => scrollToPage(state.current, false), 0);
}
function orgSelection() {
  return [...org.selected].filter((i) => i < state.pages.length).sort((a, b) => a - b);
}
function updateOrgBar() {
  const n = orgSelection().length;
  $('#orgCount').textContent = `${state.pages.length} pages · ${n} selected`;
  $$('[data-org]').forEach((b) => {
    if (['rotateLeft', 'rotateRight', 'delete', 'extract'].includes(b.dataset.org)) b.disabled = n === 0;
  });
}
function buildOrganizer() {
  const grid = $('#orgGrid');
  orgObserver.disconnect();
  grid.innerHTML = '';
  state.views.forEach((v, i) => {
    const card = document.createElement('div');
    card.className = `org-card${org.selected.has(i) ? ' selected' : ''}`;
    card.dataset.index = i;
    card.draggable = true;
    const num = document.createElement('div');
    num.className = 'num';
    num.textContent = `${i + 1}`;
    card.append(makeThumbCanvas(v, 160), num);
    card.addEventListener('click', (e) => {
      if (e.shiftKey && org.anchor !== null) {
        const [a, b] = [Math.min(org.anchor, i), Math.max(org.anchor, i)];
        if (!e.ctrlKey && !e.metaKey) org.selected.clear();
        for (let k = a; k <= b; k++) org.selected.add(k);
      } else if (e.ctrlKey || e.metaKey) {
        if (org.selected.has(i)) org.selected.delete(i);
        else org.selected.add(i);
        org.anchor = i;
      } else {
        org.selected = new Set([i]);
        org.anchor = i;
      }
      $$('.org-card').forEach((c) => c.classList.toggle('selected', org.selected.has(Number(c.dataset.index))));
      updateOrgBar();
    });
    card.addEventListener('dblclick', () => {
      state.current = i;
      closeOrganizer();
      setCurrent(i);
    });
    card.addEventListener('dragstart', (e) => {
      org.dragFrom = i;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/x-page', String(i));
    });
    card.addEventListener('dragover', (e) => {
      if (org.dragFrom === null) return;
      e.preventDefault();
      const r = card.getBoundingClientRect();
      const after = e.clientX > r.left + r.width / 2;
      card.classList.toggle('drop-after', after);
      card.classList.toggle('drop-before', !after);
    });
    card.addEventListener('dragleave', () => card.classList.remove('drop-before', 'drop-after'));
    card.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const after = card.classList.contains('drop-after');
      card.classList.remove('drop-before', 'drop-after');
      const from = org.dragFrom;
      org.dragFrom = null;
      if (from === null) return;
      let to = after ? i + 1 : i;
      if (from < to) to -= 1;
      if (from === to) return;
      guard(async () => {
        org.selected = new Set([to]);
        org.anchor = to;
        await movePage(from, to);
      });
    });
    card.addEventListener('dragend', () => (org.dragFrom = null));
    grid.append(card);
    orgObserver.observe(card);
  });
  updateOrgBar();
}
const orgActions = {
  rotateLeft: () => rotatePages(orgSelection(), -90),
  rotateRight: () => rotatePages(orgSelection(), 90),
  delete: async () => {
    const before = state.pages.length;
    await deletePages(orgSelection());
    if (state.pages.length !== before) {
      org.selected.clear();
      buildOrganizer();
    }
  },
  extract: () => saveExtracted(orgSelection()),
  blank: () => {
    const sel = orgSelection();
    return insertBlank(sel.length ? sel[sel.length - 1] + 1 : state.pages.length);
  },
  insert: () => {
    const sel = orgSelection();
    return insertPdfAt(sel.length ? sel[sel.length - 1] + 1 : state.pages.length);
  },
  done: async () => closeOrganizer(),
};
$$('[data-org]').forEach((b) => b.addEventListener('click', () => guard(orgActions[b.dataset.org])));

// ---------- Merge dialog ----------
let mergeQueue = [];
function renderMergeList() {
  const list = $('#mergeList');
  list.innerHTML = '';
  if (!mergeQueue.length) list.innerHTML = '<li class="empty">No files yet. Click "Add files…".</li>';
  mergeQueue.forEach((f, i) => {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = `${i + 1}. ${f.name}`;
    name.title = f.path;
    const up = Object.assign(document.createElement('button'), { textContent: '↑', title: 'Move up', disabled: i === 0 });
    const down = Object.assign(document.createElement('button'), { textContent: '↓', title: 'Move down', disabled: i === mergeQueue.length - 1 });
    const rm = Object.assign(document.createElement('button'), { textContent: '✕', title: 'Remove' });
    up.onclick = () => {
      [mergeQueue[i - 1], mergeQueue[i]] = [mergeQueue[i], mergeQueue[i - 1]];
      renderMergeList();
    };
    down.onclick = () => {
      [mergeQueue[i + 1], mergeQueue[i]] = [mergeQueue[i], mergeQueue[i + 1]];
      renderMergeList();
    };
    rm.onclick = () => {
      mergeQueue.splice(i, 1);
      renderMergeList();
    };
    li.append(name, up, down, rm);
    list.append(li);
  });
  $('#mergeGo').disabled = mergeQueue.length < 2;
}
async function openMergeDialog() {
  mergeQueue = [];
  renderMergeList();
  openModal('#mergeModal');
  await addMergeFiles();
}
async function addMergeFiles() {
  const files = await api.openDialog({ multi: true, title: 'Choose PDFs to merge' });
  mergeQueue.push(...files);
  renderMergeList();
}
$('#mergeAdd').addEventListener('click', () => guard(addMergeFiles));
$('#mergeGo').addEventListener('click', () =>
  guard(async () => {
    if (mergeQueue.length < 2) return;
    if (!(await confirmDiscard())) return;
    closeModal('#mergeModal');
    await mergeFiles(mergeQueue);
  })
);

// ---------- Images to PDF ----------
let imgQueue = []; // [{ name, path, data, url, width, height }]
const IMAGE_RE = /\.(jpe?g|png|webp|gif|bmp)$/i;

function mimeFor(name) {
  const ext = name.split('.').pop().toLowerCase();
  return { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp' }[ext] || 'application/octet-stream';
}

/** Read the EXIF orientation of a JPEG (1 = normal). */
function jpegOrientation(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return 1;
  let off = 2;
  while (off + 4 < v.byteLength) {
    const marker = v.getUint16(off);
    const len = v.getUint16(off + 2);
    if (marker === 0xffe1 && v.getUint32(off + 4) === 0x45786966) {
      const tiff = off + 10;
      const little = v.getUint16(tiff) === 0x4949;
      const dirStart = tiff + v.getUint32(tiff + 4, little);
      const entries = v.getUint16(dirStart, little);
      for (let i = 0; i < entries; i++) {
        const e = dirStart + 2 + i * 12;
        if (e + 10 > v.byteLength) break;
        if (v.getUint16(e, little) === 0x0112) return v.getUint16(e + 8, little);
      }
      return 1;
    }
    if ((marker & 0xff00) !== 0xff00) break;
    off += 2 + len;
  }
  return 1;
}

/** Turn an image file into bytes pdf-lib can embed (PNG or JPEG), applying EXIF rotation. */
async function imageForPdf(item) {
  const mime = mimeFor(item.name);
  if (mime === 'image/png') return { bytes: item.data, type: 'png' };
  if (mime === 'image/jpeg' && jpegOrientation(item.data) === 1) return { bytes: item.data, type: 'jpg' };
  // Other formats, or rotated JPEG photos: redraw through a canvas (the browser applies EXIF rotation).
  const img = await loadImage(item.url);
  const c = document.createElement('canvas');
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext('2d');
  const isJpeg = mime === 'image/jpeg';
  if (isJpeg) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
  }
  ctx.drawImage(img, 0, 0);
  const blob = await new Promise((res) => c.toBlob(res, isJpeg ? 'image/jpeg' : 'image/png', 0.92));
  return { bytes: new Uint8Array(await blob.arrayBuffer()), type: isJpeg ? 'jpg' : 'png' };
}

async function addImageFiles(files) {
  for (const f of files) {
    if (!IMAGE_RE.test(f.name)) continue;
    const url = URL.createObjectURL(new Blob([f.data], { type: mimeFor(f.name) }));
    let width = 0;
    let height = 0;
    try {
      const img = await loadImage(url);
      width = img.naturalWidth;
      height = img.naturalHeight;
    } catch {
      URL.revokeObjectURL(url);
      toast(`Skipped ${f.name}: the image could not be read.`, true);
      continue;
    }
    imgQueue.push({ ...f, url, width, height });
  }
  renderImgList();
}
function renderImgList() {
  const list = $('#imgList');
  list.innerHTML = '';
  if (!imgQueue.length) list.innerHTML = '<li class="empty">No images yet. Click "Add images…".</li>';
  imgQueue.forEach((f, i) => {
    const li = document.createElement('li');
    const thumb = Object.assign(document.createElement('img'), { src: f.url, alt: '' });
    const name = Object.assign(document.createElement('span'), { className: 'name', textContent: `${i + 1}. ${f.name}`, title: f.path || f.name });
    const dims = Object.assign(document.createElement('span'), { className: 'dims', textContent: `${f.width}×${f.height}` });
    const up = Object.assign(document.createElement('button'), { textContent: '↑', title: 'Move up', disabled: i === 0 });
    const down = Object.assign(document.createElement('button'), { textContent: '↓', title: 'Move down', disabled: i === imgQueue.length - 1 });
    const rm = Object.assign(document.createElement('button'), { textContent: '✕', title: 'Remove' });
    up.onclick = () => {
      [imgQueue[i - 1], imgQueue[i]] = [imgQueue[i], imgQueue[i - 1]];
      renderImgList();
    };
    down.onclick = () => {
      [imgQueue[i + 1], imgQueue[i]] = [imgQueue[i], imgQueue[i + 1]];
      renderImgList();
    };
    rm.onclick = () => {
      URL.revokeObjectURL(f.url);
      imgQueue.splice(i, 1);
      renderImgList();
    };
    li.append(thumb, name, dims, up, down, rm);
    list.append(li);
  });
  $('#imgGo').disabled = !imgQueue.length;
}
function clearImgQueue() {
  imgQueue.forEach((f) => URL.revokeObjectURL(f.url));
  imgQueue = [];
}
async function openImagesDialog(initialFiles = null) {
  clearImgQueue();
  renderImgList();
  openModal('#imgModal');
  if (initialFiles) await addImageFiles(initialFiles);
  else await addImageFiles(await api.openImages());
}
$('#imgAdd').addEventListener('click', () => guard(async () => addImageFiles(await api.openImages())));
$('#imgPageSize').addEventListener('change', (e) => ($('#imgOrientation').disabled = e.target.value === 'fit'));
$('#imgGo').addEventListener('click', () =>
  guard(async () => {
    if (!imgQueue.length) return;
    const options = { pageSize: $('#imgPageSize').value, orientation: $('#imgOrientation').value, margin: Number($('#imgMargin').value) };
    const mode = $('input[name=imgMode]:checked').value;
    if (mode === 'combine') {
      if (!(await confirmDiscard())) return;
      setStatus('Creating PDF…');
      const images = [];
      for (const f of imgQueue) images.push(await imageForPdf(f));
      const doc = await ops.imagesToPdf(images, options);
      const bytes = await doc.save();
      const name = imgQueue.length === 1 ? `${imgQueue[0].name.replace(/\.[^.]+$/, '')}.pdf` : 'Images.pdf';
      closeModal('#imgModal');
      setStatus('');
      await loadDocument(bytes, null, name, { dirty: true });
      clearImgQueue();
      toast(`Created a ${doc.getPageCount()}-page PDF. Press Ctrl+S to save it.`);
    } else {
      const dir = await api.chooseFolder({ title: 'Choose where to save the PDFs' });
      if (!dir) return;
      closeModal('#imgModal');
      let n = 0;
      for (const f of imgQueue) {
        setStatus(`Converting ${++n} of ${imgQueue.length}…`);
        const doc = await ops.imagesToPdf([await imageForPdf(f)], options);
        await api.writeUnique(dir, `${f.name.replace(/\.[^.]+$/, '')}.pdf`, await doc.save());
      }
      setStatus('');
      toast(`Saved ${n} PDF file${n === 1 ? '' : 's'} to ${dir}.`);
      clearImgQueue();
    }
  })
);

// ---------- Saving ----------
async function save(asNew = false) {
  if (!state.doc) return;
  commitActiveEditor();
  let target = state.filePath;
  if (asNew || !target) {
    target = await api.saveDialog({ defaultName: state.fileName || 'document.pdf' });
    if (!target) return;
  }
  setStatus('Saving…');
  const out = await ops.buildOutput(state.bytes, annotsList(), state.security);
  await api.writeFile(target, out);
  state.filePath = target;
  state.fileName = target.split(/[\\/]/).pop();
  state.dirty = false;
  updateTitle();
  setStatus('');
  toast(state.security ? 'Saved with password protection.' : 'Saved.');
}

// ---------- Password protection ----------
function openProtect() {
  const s = state.security;
  $('#pwUser').value = s ? s.userPassword : '';
  $('#pwUser2').value = s ? s.userPassword : '';
  const restricted = !!(s && s.permissions);
  $('#pwRestrict').checked = restricted;
  $('#pwRestrictBox').classList.toggle('hidden', !restricted);
  $('#pwOwner').value = s && s.ownerPassword !== s.userPassword ? s.ownerPassword : '';
  const p = (s && s.permissions) || {};
  $('#permPrint').checked = restricted ? !!p.printing : true;
  $('#permCopy').checked = restricted ? !!p.copying : false;
  $('#permEdit').checked = restricted ? !!p.modifying : false;
  $('#pwRemove').classList.toggle('hidden', !s);
  openModal('#protectModal');
  setTimeout(() => $('#pwUser').focus(), 0);
}
$('#pwRestrict').addEventListener('change', (e) => $('#pwRestrictBox').classList.toggle('hidden', !e.target.checked));
$('#pwApply').addEventListener('click', () =>
  guard(async () => {
    const pw = $('#pwUser').value;
    if (pw.length < 4) throw new Error('Use a password of at least 4 characters.');
    if (pw !== $('#pwUser2').value) throw new Error('The passwords do not match.');
    const security = { userPassword: pw, ownerPassword: pw, permissions: null };
    if ($('#pwRestrict').checked) {
      const owner = $('#pwOwner').value;
      if (owner.length < 4) throw new Error('Enter a permissions password of at least 4 characters.');
      if (owner === pw) throw new Error('The permissions password must differ from the open password.');
      const edit = $('#permEdit').checked;
      security.ownerPassword = owner;
      security.permissions = {
        printing: $('#permPrint').checked ? 'highResolution' : false,
        copying: $('#permCopy').checked,
        modifying: edit,
        annotating: edit,
        fillingForms: edit,
        documentAssembly: edit,
        contentAccessibility: true,
      };
    }
    state.security = security;
    closeModal('#protectModal');
    markDirty();
    toast('Password protection will be applied when you save (Ctrl+S).');
  })
);
$('#pwRemove').addEventListener('click', () => {
  state.security = null;
  closeModal('#protectModal');
  markDirty();
  toast('Protection removed. Save to write an unprotected file.');
});

// ---------- Annotations ----------
function pageRotation(i) {
  return state.views[i].viewport.rotation || 0;
}
function toPdf(i, x, y) {
  return state.views[i].viewport.convertToPdfPoint(x, y);
}
function toView(i, x, y) {
  return state.views[i].viewport.convertToViewportPoint(x, y);
}
function localPoint(overlay, e) {
  const r = overlay.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

function renderAllOverlays() {
  state.views.forEach((_, i) => renderOverlay(i));
}

function renderOverlay(i) {
  const view = state.views[i];
  if (!view) return;
  const ov = view.overlay;
  ov.querySelectorAll('.annot, .search-hit').forEach((n) => n.remove());
  const rot = pageRotation(i);
  state.pages[i].annots.forEach((a, idx) => {
    let el;
    if (a.type === 'highlight') {
      const [x1, y1] = toView(i, a.x, a.y);
      const [x2, y2] = toView(i, a.x + a.w, a.y + a.h);
      el = document.createElement('div');
      el.className = 'annot hl';
      Object.assign(el.style, { left: `${Math.min(x1, x2)}px`, top: `${Math.min(y1, y2)}px`, width: `${Math.abs(x2 - x1)}px`, height: `${Math.abs(y2 - y1)}px`, background: a.color });
    } else if (a.type === 'ink') {
      el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      el.setAttribute('class', 'annot ink');
      const pl = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      pl.setAttribute('points', a.points.map(([x, y]) => toView(i, x, y).join(',')).join(' '));
      Object.entries({ fill: 'none', stroke: a.color, 'stroke-width': a.width * state.scale, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }).forEach(([k, v]) => pl.setAttribute(k, v));
      pl.dataset.idx = idx;
      el.append(pl);
    } else if (a.type === 'text' || a.type === 'image') {
      const [vx, vy] = toView(i, a.x, a.y);
      el = document.createElement('div');
      el.style.left = `${vx}px`;
      el.style.top = `${vy}px`;
      el.style.transform = `rotate(${rot - (a.rot || 0)}deg)`;
      if (a.type === 'text') {
        el.className = 'annot txt';
        el.textContent = a.text;
        el.style.fontSize = `${a.size * state.scale}px`;
        el.style.color = a.color;
      } else {
        el.className = 'annot img';
        el.style.width = `${a.w * state.scale}px`;
        el.style.height = `${a.h * state.scale}px`;
        const img = document.createElement('img');
        img.src = a.dataUrl;
        el.append(img);
      }
    }
    el.dataset.idx = idx;
    const sel = state.selected && state.selected.page === i && state.selected.index === idx;
    if (sel) {
      el.classList.add('selected');
      if (a.type !== 'ink') {
        const del = document.createElement('button');
        del.className = 'del-btn';
        del.textContent = '×';
        del.title = 'Delete (Del)';
        del.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
          deleteSelected();
        });
        el.append(del);
      }
      if (a.type === 'image') {
        const h = document.createElement('div');
        h.className = 'handle';
        el.append(h);
      }
    }
    ov.append(el);
  });
  renderSearchHits(i);
}

function addAnnot(i, a) {
  pushHistory();
  state.pages[i].annots.push(a);
  state.selected = { page: i, index: state.pages[i].annots.length - 1 };
  markDirty();
  renderOverlay(i);
}
function deleteSelected() {
  const s = state.selected;
  if (!s) return;
  pushHistory();
  state.pages[s.page].annots.splice(s.index, 1);
  state.selected = null;
  markDirty();
  renderOverlay(s.page);
}
function select(sel) {
  const prev = state.selected;
  state.selected = sel;
  if (prev) renderOverlay(prev.page);
  if (sel && (!prev || prev.page !== sel.page)) renderOverlay(sel.page);
}

function setTool(tool) {
  commitActiveEditor();
  state.tool = tool;
  document.body.dataset.tool = tool;
  $$('#tools [data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
  if (TOOL_COLORS[tool]) $('#color').value = TOOL_COLORS[tool];
  if (tool !== 'select' && state.selected) select(null);
  if (tool === 'signature' && !localStorage.getItem(SIG_KEY)) openSignatureModal();
  if (tool === 'stamp') openStampModal();
  if (tool === 'dsign') toast('Click on the page where the signature box should go.');
}
$('#color').addEventListener('input', (e) => {
  if (TOOL_COLORS[state.tool]) TOOL_COLORS[state.tool] = e.target.value;
  const s = state.selected;
  if (s) {
    const a = state.pages[s.page].annots[s.index];
    if (a.color) {
      pushHistory();
      a.color = e.target.value;
      markDirty();
      renderOverlay(s.page);
    }
  }
});

// Pointer interaction on the annotation layer
let gesture = null;
$('#pages').addEventListener('pointerdown', (e) => {
  const ov = e.target.closest('.overlay');
  if (!ov || e.button !== 0) return;
  const i = Number(ov.dataset.index);
  if (e.target.closest('.text-editor')) return;
  commitActiveEditor();
  const [x, y] = localPoint(ov, e);
  setCurrent(i);

  if (state.tool === 'select') {
    const annEl = e.target.closest('[data-idx]');
    if (!annEl) return select(null);
    const idx = Number(annEl.dataset.idx);
    select({ page: i, index: idx });
    const a = state.pages[i].annots[idx];
    gesture = { kind: e.target.classList.contains('handle') ? 'resize' : 'move', i, ov, start: [x, y], orig: structuredClone(a), pushed: false };
  } else if (state.tool === 'highlight') {
    const tmp = document.createElement('div');
    tmp.className = 'annot hl';
    tmp.style.background = $('#color').value;
    ov.append(tmp);
    gesture = { kind: 'highlight', i, ov, start: [x, y], tmp };
  } else if (state.tool === 'ink') {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'annot ink');
    const pl = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    const width = Math.max(1, Number($('#size').value) / 7);
    Object.entries({ fill: 'none', stroke: $('#color').value, 'stroke-width': width * state.scale, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }).forEach(([k, v]) => pl.setAttribute(k, v));
    svg.append(pl);
    ov.append(svg);
    gesture = { kind: 'ink', i, ov, pts: [[x, y]], pl, width };
  } else if (state.tool === 'text') {
    e.preventDefault();
    openTextEditor(i, x, y);
    return;
  } else if (state.tool === 'signature') {
    const dataUrl = localStorage.getItem(SIG_KEY);
    if (!dataUrl) return openSignatureModal();
    placeImage(i, x, y, dataUrl, 160, 'Signature placed. Drag to move, pull the dot to resize.');
    return;
  } else if (state.tool === 'stamp') {
    if (!state.stamp) return openStampModal();
    placeImage(i, x, y, state.stamp.dataUrl, state.stamp.width, 'Stamp placed. Drag to move, pull the dot to resize.');
    return;
  } else if (state.tool === 'dsign') {
    const [px, py] = toPdf(i, x, y);
    setTool('select');
    guard(() => performDigitalSign({ pageIndex: i, x: px, y: py - 58 }));
    return;
  }
  if (gesture) ov.setPointerCapture(e.pointerId);
});

$('#pages').addEventListener('pointermove', (e) => {
  if (!gesture) return;
  const g = gesture;
  const [x, y] = localPoint(g.ov, e);
  if (g.kind === 'highlight') {
    const [sx, sy] = g.start;
    Object.assign(g.tmp.style, { left: `${Math.min(sx, x)}px`, top: `${Math.min(sy, y)}px`, width: `${Math.abs(x - sx)}px`, height: `${Math.abs(y - sy)}px` });
  } else if (g.kind === 'ink') {
    g.pts.push([x, y]);
    g.pl.setAttribute('points', g.pts.map((p) => p.join(',')).join(' '));
  } else if (g.kind === 'move' || g.kind === 'resize') {
    if (Math.hypot(x - g.start[0], y - g.start[1]) < 2 && !g.pushed) return;
    if (!g.pushed) {
      pushHistory();
      g.pushed = true;
    }
    const a = state.pages[g.i].annots[state.selected.index];
    if (g.kind === 'move') {
      const [px0, py0] = toPdf(g.i, ...g.start);
      const [px1, py1] = toPdf(g.i, x, y);
      const dx = px1 - px0;
      const dy = py1 - py0;
      if (a.type === 'ink') a.points = g.orig.points.map(([px, py]) => [px + dx, py + dy]);
      else {
        a.x = g.orig.x + dx;
        a.y = g.orig.y + dy;
      }
    } else {
      const w = Math.max(20, g.orig.w + (x - g.start[0]) / state.scale);
      a.w = w;
      a.h = (g.orig.h / g.orig.w) * w;
    }
    markDirty();
    renderOverlay(g.i);
  }
});

$('#pages').addEventListener('pointerup', (e) => {
  if (!gesture) return;
  const g = gesture;
  gesture = null;
  const [x, y] = localPoint(g.ov, e);
  if (g.kind === 'highlight') {
    g.tmp.remove();
    if (Math.abs(x - g.start[0]) < 4 || Math.abs(y - g.start[1]) < 4) return;
    const [ax, ay] = toPdf(g.i, ...g.start);
    const [bx, by] = toPdf(g.i, x, y);
    addAnnot(g.i, { type: 'highlight', x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay), color: $('#color').value });
    state.selected = null;
    renderOverlay(g.i);
  } else if (g.kind === 'ink') {
    g.pl.parentNode.remove();
    if (g.pts.length < 2) return;
    addAnnot(g.i, { type: 'ink', points: g.pts.map(([px, py]) => toPdf(g.i, px, py)), color: $('#color').value, width: g.width });
    state.selected = null;
    renderOverlay(g.i);
  }
});

$('#pages').addEventListener('dblclick', (e) => {
  if (state.tool !== 'select') return;
  const el = e.target.closest('.annot.txt');
  if (!el) return;
  const i = Number(el.closest('.overlay').dataset.index);
  const idx = Number(el.dataset.idx);
  const a = state.pages[i].annots[idx];
  const [vx, vy] = toView(i, a.x, a.y);
  openTextEditor(i, vx, vy, idx);
});

// Text editor
let activeEditor = null;
function openTextEditor(i, x, y, editIdx = null) {
  const ov = state.views[i].overlay;
  const existing = editIdx !== null ? state.pages[i].annots[editIdx] : null;
  const size = existing ? existing.size : Number($('#size').value);
  const ta = document.createElement('textarea');
  ta.className = 'text-editor';
  ta.style.left = `${x}px`;
  ta.style.top = `${y}px`;
  ta.style.fontSize = `${size * state.scale}px`;
  ta.style.color = existing ? existing.color : $('#color').value;
  ta.value = existing ? existing.text : '';
  ta.rows = Math.max(1, ta.value.split('\n').length);
  ta.placeholder = 'Type here…';
  ov.append(ta);
  if (existing) {
    const n = ov.querySelector(`.annot.txt[data-idx="${editIdx}"]`);
    if (n) n.style.visibility = 'hidden';
  }
  activeEditor = { ta, i, x, y, editIdx, size, color: ta.style.color };
  ta.addEventListener('input', () => (ta.rows = Math.max(1, ta.value.split('\n').length)));
  ta.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape') {
      ta.value = existing ? existing.text : '';
      commitActiveEditor();
    } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) commitActiveEditor();
  });
  ta.addEventListener('blur', () => setTimeout(commitActiveEditor, 0));
  ta.focus();
  setTimeout(() => ta.focus(), 0);
}
function commitActiveEditor() {
  const ed = activeEditor;
  if (!ed) return;
  activeEditor = null;
  const text = ed.ta.value.replace(/\s+$/, '');
  ed.ta.remove();
  const annots = state.pages[ed.i] ? state.pages[ed.i].annots : null;
  if (!annots) return;
  if (ed.editIdx !== null) {
    const a = annots[ed.editIdx];
    if (!a) return;
    if (!text) {
      state.selected = { page: ed.i, index: ed.editIdx };
      deleteSelected();
    } else if (text !== a.text) {
      pushHistory();
      a.text = text;
      markDirty();
    }
    renderOverlay(ed.i);
  } else if (text) {
    const [px, py] = toPdf(ed.i, ed.x, ed.y);
    addAnnot(ed.i, { type: 'text', x: px, y: py, text, size: ed.size, color: rgbToHex(ed.color), rot: pageRotation(ed.i) });
  }
}
function rgbToHex(c) {
  if (c.startsWith('#')) return c;
  const m = c.match(/\d+/g);
  if (!m) return '#111111';
  return `#${m.slice(0, 3).map((n) => Number(n).toString(16).padStart(2, '0')).join('')}`;
}

/** Place an image (signature or stamp) centred on the click point. `width` is in PDF points. */
function placeImage(i, x, y, dataUrl, width, message) {
  const img = new Image();
  img.onload = () => {
    const w = width;
    const h = (img.height / img.width) * w;
    const [px, py] = toPdf(i, x - (w * state.scale) / 2, y - (h * state.scale) / 2);
    addAnnot(i, { type: 'image', x: px, y: py, w, h, dataUrl, rot: pageRotation(i) });
    setTool('select');
    state.selected = { page: i, index: state.pages[i].annots.length - 1 };
    renderOverlay(i);
    toast(message);
  };
  img.src = dataUrl;
}

// ---------- Signature ----------
let sigTab = 'draw';
let sigUploadUrl = null;
const sigCanvas = $('#sigCanvas');
const sigCtx = sigCanvas.getContext('2d');
let sigDrawing = false;
let sigHasInk = false;

function openSignatureModal() {
  sigCtx.clearRect(0, 0, sigCanvas.width, sigCanvas.height);
  sigHasInk = false;
  $('#sigTypeInput').value = '';
  $('#sigTypePreview').textContent = '';
  sigUploadUrl = null;
  $('#sigUploadPreview').classList.add('hidden');
  $('#sigUpload').value = '';
  openModal('#sigModal');
}
$$('[data-sigtab]').forEach((b) =>
  b.addEventListener('click', () => {
    sigTab = b.dataset.sigtab;
    $$('[data-sigtab]').forEach((x) => x.classList.toggle('active', x === b));
    $$('[data-sigpane]').forEach((p) => p.classList.toggle('hidden', p.dataset.sigpane !== sigTab));
  })
);
function sigPos(e) {
  const r = sigCanvas.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * sigCanvas.width, ((e.clientY - r.top) / r.height) * sigCanvas.height];
}
sigCanvas.addEventListener('pointerdown', (e) => {
  sigDrawing = true;
  sigCanvas.setPointerCapture(e.pointerId);
  Object.assign(sigCtx, { lineWidth: 2.5, lineCap: 'round', lineJoin: 'round', strokeStyle: '#1e3a8a' });
  sigCtx.beginPath();
  sigCtx.moveTo(...sigPos(e));
});
sigCanvas.addEventListener('pointermove', (e) => {
  if (!sigDrawing) return;
  sigCtx.lineTo(...sigPos(e));
  sigCtx.stroke();
  sigHasInk = true;
});
sigCanvas.addEventListener('pointerup', () => (sigDrawing = false));
$('#sigClear').addEventListener('click', () => {
  sigCtx.clearRect(0, 0, sigCanvas.width, sigCanvas.height);
  sigHasInk = false;
});
$('#sigTypeInput').addEventListener('input', (e) => ($('#sigTypePreview').textContent = e.target.value));
function readImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read the image.'));
    reader.readAsDataURL(file);
  });
}
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error('Could not read the image.'));
    im.src = url;
  });
}
/** Normalise any image to a PNG at most `max` pixels wide. */
async function toPng(url, max = 1200) {
  const img = await loadImage(url);
  const c = document.createElement('canvas');
  const s = Math.min(1, max / img.width);
  c.width = Math.round(img.width * s);
  c.height = Math.round(img.height * s);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/png');
}
$('#sigUpload').addEventListener('change', (e) =>
  guard(async () => {
    const f = e.target.files[0];
    if (!f) return;
    sigUploadUrl = await readImageFile(f);
    const img = $('#sigUploadPreview');
    img.src = sigUploadUrl;
    img.classList.remove('hidden');
  })
);

/** Crop transparent margins from a canvas and return a PNG data URL. */
function trimCanvas(src) {
  const { width, height } = src;
  const data = src.getContext('2d').getImageData(0, 0, width, height).data;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 10) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  const pad = 6;
  minX = Math.max(0, minX - pad);
  minY = Math.max(0, minY - pad);
  maxX = Math.min(width - 1, maxX + pad);
  maxY = Math.min(height - 1, maxY + pad);
  const out = document.createElement('canvas');
  out.width = maxX - minX + 1;
  out.height = maxY - minY + 1;
  out.getContext('2d').drawImage(src, minX, minY, out.width, out.height, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}

async function buildSignature() {
  if (sigTab === 'draw') {
    if (!sigHasInk) throw new Error('Draw your signature first.');
    return trimCanvas(sigCanvas);
  }
  if (sigTab === 'type') {
    const name = $('#sigTypeInput').value.trim();
    if (!name) throw new Error('Type your name first.');
    const c = document.createElement('canvas');
    c.width = 900;
    c.height = 220;
    const ctx = c.getContext('2d');
    ctx.font = '96px "Segoe Script", "Brush Script MT", "Lucida Handwriting", cursive';
    ctx.fillStyle = '#1e3a8a';
    ctx.textBaseline = 'middle';
    ctx.fillText(name, 20, 110, 860);
    return trimCanvas(c);
  }
  if (!sigUploadUrl) throw new Error('Choose a signature image first.');
  return toPng(sigUploadUrl);
}
$('#sigUse').addEventListener('click', () =>
  guard(async () => {
    const url = await buildSignature();
    if (!url) throw new Error('The signature is empty.');
    localStorage.setItem(SIG_KEY, url);
    closeModal('#sigModal');
    if (state.tool !== 'signature') setTool('signature');
    toast('Click on the page to place your signature.');
  })
);

// ---------- Stamps ----------
const PRESET_STAMPS = [
  { text: 'APPROVED', color: '#15803d' },
  { text: 'REJECTED', color: '#b91c1c' },
  { text: 'RECEIVED', color: '#1d4ed8' },
  { text: 'PAID', color: '#15803d' },
  { text: 'CONFIDENTIAL', color: '#b91c1c' },
  { text: 'COPY', color: '#475569' },
  { text: 'DRAFT', color: '#7c3aed' },
  { text: 'FINAL', color: '#1d4ed8' },
  { text: 'VERIFIED', color: '#0f766e' },
  { text: 'FOR REVIEW', color: '#c2410c' },
];

function todayLabel() {
  return new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).toUpperCase();
}

/** Draw a rubber-stamp style image and return a PNG data URL. */
function makeTextStamp(text, color, withDate) {
  const label = text.toUpperCase();
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  const font = (weight, px) => `${weight} ${px}px "Segoe UI", Arial, sans-serif`;
  ctx.font = font(800, 64);
  const textW = ctx.measureText(label).width;
  const w = Math.ceil(textW + 68);
  const h = withDate ? 150 : 112;
  c.width = w + 8;
  c.height = h + 8;
  ctx.translate(4, 4);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.9;
  const roundRect = (x, y, ww, hh, rad) => {
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + ww, y, x + ww, y + hh, rad);
    ctx.arcTo(x + ww, y + hh, x, y + hh, rad);
    ctx.arcTo(x, y + hh, x, y, rad);
    ctx.arcTo(x, y, x + ww, y, rad);
    ctx.closePath();
  };
  ctx.lineWidth = 7;
  roundRect(0, 0, w, h, 16);
  ctx.stroke();
  ctx.lineWidth = 2.5;
  roundRect(10, 10, w - 20, h - 20, 10);
  ctx.stroke();
  ctx.font = font(800, 64);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, w / 2, withDate ? 62 : h / 2 + 2);
  if (withDate) {
    ctx.font = font(700, 26);
    ctx.fillText(todayLabel(), w / 2, 116);
  }
  return c.toDataURL('image/png');
}

function savedStamps() {
  try {
    return JSON.parse(localStorage.getItem(STAMPS_KEY) || '[]');
  } catch {
    return [];
  }
}
function chooseStamp(dataUrl, width) {
  state.stamp = { dataUrl, width };
  closeModal('#stampModal');
  if (state.tool !== 'stamp') {
    state.tool = 'stamp';
    document.body.dataset.tool = 'stamp';
    $$('#tools [data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === 'stamp'));
  }
  toast('Click on the page to place the stamp.');
}
function stampOption(dataUrl, onClick, onRemove) {
  const b = document.createElement('div');
  b.className = 'stamp-option';
  const img = document.createElement('img');
  img.src = dataUrl;
  b.append(img);
  b.addEventListener('click', onClick);
  if (onRemove) {
    const x = document.createElement('button');
    x.className = 'remove';
    x.textContent = '✕';
    x.title = 'Remove saved stamp';
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      onRemove();
    });
    b.append(x);
  }
  return b;
}
function renderStampModal() {
  const withDate = $('#stampDate').checked;
  const grid = $('#stampGrid');
  grid.innerHTML = '';
  for (const s of PRESET_STAMPS) {
    const url = makeTextStamp(s.text, s.color, withDate);
    grid.append(stampOption(url, () => chooseStamp(url, 150)));
  }
  const saved = $('#stampSaved');
  saved.innerHTML = '';
  savedStamps().forEach((s, idx) => {
    saved.append(
      stampOption(
        s.dataUrl,
        () => chooseStamp(s.dataUrl, s.width || 110),
        () => {
          const list = savedStamps();
          list.splice(idx, 1);
          localStorage.setItem(STAMPS_KEY, JSON.stringify(list));
          renderStampModal();
        }
      )
    );
  });
}
function openStampModal() {
  renderStampModal();
  openModal('#stampModal');
}
$('#stampDate').addEventListener('change', renderStampModal);
$('#stampCustomAdd').addEventListener('click', () => {
  const text = $('#stampText').value.trim();
  if (!text) return toast('Type the stamp text first.', true);
  chooseStamp(makeTextStamp(text, $('#stampColor').value, $('#stampDate').checked), 150);
});
$('#stampUpload').addEventListener('change', (e) =>
  guard(async () => {
    const f = e.target.files[0];
    if (!f) return;
    const url = await toPng(await readImageFile(f), 800);
    const list = savedStamps();
    list.unshift({ dataUrl: url, width: 110 });
    try {
      localStorage.setItem(STAMPS_KEY, JSON.stringify(list.slice(0, 12)));
    } catch {
      throw new Error('The image is too large to save. Try a smaller PNG.');
    }
    e.target.value = '';
    chooseStamp(url, 110);
  })
);

// ---------- Digital signature ----------
function openDigitalSign() {
  commitActiveEditor();
  $('#dsPw').value = '';
  $('#dsCreateBox').classList.add('hidden');
  showIdInfo();
  openModal('#dsignModal');
}
function showIdInfo() {
  const info = $('#dsIdInfo');
  if (!state.digitalId) return info.classList.add('hidden');
  info.textContent = `Digital ID: ${state.digitalId.name}`;
  info.classList.remove('hidden');
}
$('#dsChoose').addEventListener('click', () =>
  guard(async () => {
    const f = await api.certOpen();
    if (!f) return;
    state.digitalId = { name: f.name, data: f.data };
    showIdInfo();
    $('#dsPw').focus();
  })
);
$('#dsCreateToggle').addEventListener('click', () => $('#dsCreateBox').classList.toggle('hidden'));
$('#dsCreate').addEventListener('click', () =>
  guard(async () => {
    const opts = {
      commonName: $('#dsNewName').value.trim(),
      organization: $('#dsNewOrg').value.trim(),
      email: $('#dsNewEmail').value.trim(),
      password: $('#dsNewPw').value,
    };
    if (!opts.commonName) throw new Error('Enter your full name.');
    if (opts.password.length < 4) throw new Error('Use a password of at least 4 characters.');
    setStatus('Creating digital ID…');
    const p12 = await api.certCreate(opts);
    setStatus('');
    const target = await api.saveDialog({ title: 'Save your digital ID', defaultName: `${opts.commonName.replace(/[^\w-]+/g, '_')}.p12`, ext: 'p12' });
    if (!target) return;
    await api.writeFile(target, p12);
    state.digitalId = { name: target.split(/[\\/]/).pop(), data: p12 };
    $('#dsPw').value = opts.password;
    $('#dsCreateBox').classList.add('hidden');
    showIdInfo();
    toast('Digital ID created and saved. Keep the file and its password safe.');
  })
);
$('#dsGo').addEventListener('click', () =>
  guard(async () => {
    if (!state.digitalId) throw new Error('Choose or create a digital ID first.');
    const info = await api.certInfo(state.digitalId.data, $('#dsPw').value);
    if (new Date(info.validTo) < new Date()) throw new Error(`This digital ID expired on ${new Date(info.validTo).toLocaleDateString()}.`);
    state.pendingDigitalSign = { password: $('#dsPw').value, reason: $('#dsReason').value.trim(), location: $('#dsLocation').value.trim() };
    closeModal('#dsignModal');
    if ($('#dsVisible').checked) setTool('dsign');
    else await performDigitalSign(null);
  })
);
async function performDigitalSign(visible) {
  const p = state.pendingDigitalSign;
  if (!p) return;
  state.pendingDigitalSign = null;
  if (state.security) {
    const r = await api.confirm({
      message: 'The signed copy will be saved without a password.',
      detail: 'Password protection and digital signatures cannot be combined here. Your current document keeps its protection setting.',
      buttons: ['Continue', 'Cancel'],
    });
    if (r !== 0) return;
  }
  setStatus('Signing…');
  const pdf = await ops.buildOutput(state.bytes, annotsList());
  const res = await api.signPdf(pdf, { p12: state.digitalId.data, password: p.password, reason: p.reason, location: p.location, visible });
  setStatus('');
  const target = await api.saveDialog({ title: 'Save signed PDF', defaultName: `${baseName(state.fileName)}-signed.pdf` });
  if (!target) return;
  await api.writeFile(target, res.bytes);
  toast(`Signed by ${res.info.commonName} and saved as ${target.split(/[\\/]/).pop()}. Any later change to that file will invalidate the signature.`);
}

// ---------- Search ----------
async function runSearch(query) {
  const q = query.trim().toLowerCase();
  state.search = { query: q, hits: [], pos: -1 };
  if (!q) {
    renderAllOverlays();
    setStatus('');
    return;
  }
  setStatus('Searching…');
  for (let i = 0; i < state.views.length; i++) {
    const tc = await state.views[i].page.getTextContent();
    tc.items.forEach((item) => {
      if (item.str && item.str.toLowerCase().includes(q)) state.search.hits.push({ page: i, item });
    });
  }
  renderAllOverlays();
  if (!state.search.hits.length) setStatus(`No matches for "${query}"`);
}
function nextHit(dir = 1) {
  const s = state.search;
  if (!s.hits.length) return;
  s.pos = (s.pos + dir + s.hits.length) % s.hits.length;
  const h = s.hits[s.pos];
  setStatus(`Match ${s.pos + 1} of ${s.hits.length} (page ${h.page + 1})`);
  renderAllOverlays();
  const el = state.views[h.page].overlay.querySelector('.search-hit.active');
  if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  else scrollToPage(h.page);
}
function renderSearchHits(i) {
  const s = state.search;
  if (!s.hits.length) return;
  const view = state.views[i];
  s.hits.forEach((h, k) => {
    if (h.page !== i) return;
    const tx = pdfjsLib.Util.transform(view.viewport.transform, h.item.transform);
    const fontH = Math.hypot(tx[2], tx[3]);
    const angle = Math.atan2(tx[1], tx[0]);
    const el = document.createElement('div');
    el.className = `search-hit${k === s.pos ? ' active' : ''}`;
    Object.assign(el.style, {
      left: `${tx[4]}px`,
      top: `${tx[5] - fontH}px`,
      width: `${h.item.width * state.scale}px`,
      height: `${fontH * 1.15}px`,
      transformOrigin: `0 ${fontH}px`,
      transform: `rotate(${angle}rad)`,
    });
    view.overlay.append(el);
  });
}
$('#search').addEventListener('keydown', (e) =>
  guard(async () => {
    if (e.key !== 'Enter') return;
    const val = e.target.value;
    if (val.trim().toLowerCase() !== state.search.query) await runSearch(val);
    nextHit(e.shiftKey ? -1 : 1);
  })
);
$('#search').addEventListener('input', (e) => {
  if (!e.target.value) runSearch('');
});

// ---------- Form panel ----------
function renderFormPanel() {
  const panel = $('#formPanel');
  panel.innerHTML = '';
  const fields = state.doc ? ops.listFormFields(state.doc) : [];
  const usable = fields.filter((f) => f.type !== 'unsupported');
  if (!usable.length) {
    panel.innerHTML = '<div class="empty">This document has no fillable form fields.</div>';
    return;
  }
  for (const f of usable) {
    const wrap = document.createElement('div');
    wrap.className = 'form-field';
    const label = document.createElement('label');
    label.textContent = f.name;
    wrap.append(label);
    let input;
    if (f.type === 'text') {
      input = document.createElement(f.multiline ? 'textarea' : 'input');
      if (!f.multiline) input.type = 'text';
      input.value = f.value;
    } else if (f.type === 'checkbox') {
      input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = f.value;
    } else {
      input = document.createElement('select');
      input.add(new Option('—', ''));
      f.options.forEach((o) => input.add(new Option(o, o)));
      input.value = f.value;
    }
    input.disabled = f.readOnly;
    input.addEventListener('change', () =>
      guard(async () => {
        pushHistory();
        ops.setFormField(state.doc, f.name, f.type === 'checkbox' ? input.checked : input.value);
        await commitDoc();
      })
    );
    wrap.append(input);
    panel.append(wrap);
  }
}
$$('#sidebar .tab').forEach((b) =>
  b.addEventListener('click', () => {
    $$('#sidebar .tab').forEach((x) => x.classList.toggle('active', x === b));
    $('#thumbs').classList.toggle('hidden', b.dataset.tab !== 'thumbs');
    $('#formPanel').classList.toggle('hidden', b.dataset.tab !== 'form');
  })
);

// ---------- Actions & shortcuts ----------
const actions = {
  open: async () => openFiles(await api.openDialog({ multi: false })),
  openMerge: openMergeDialog,
  imagesToPdf: () => openImagesDialog(),
  save: () => save(false),
  saveAs: () => save(true),
  close: closeDocument,
  undo,
  insert: () => insertPdfAt(state.current + 1),
  extract: async () => openExtract(),
  organize: async () => (isOrganizing() ? closeOrganizer() : openOrganizer()),
  rotateLeft: () => rotatePages([state.current], -90),
  rotateRight: () => rotatePages([state.current], 90),
  deletePage: () => deletePages([state.current]),
  blankPage: () => insertBlank(state.current + 1),
  password: async () => openProtect(),
  digitalSign: async () => openDigitalSign(),
  zoomIn: async () => zoomStep(1),
  zoomOut: async () => zoomStep(-1),
  fitWidth: async () => setZoom(0, 'fit'),
  find: async () => {
    $('#search').focus();
    $('#search').select();
  },
};
const NO_DOC_ACTIONS = ['open', 'openMerge', 'imagesToPdf'];
function runAction(name) {
  const fn = actions[name];
  if (!fn) return;
  if (!state.doc && !NO_DOC_ACTIONS.includes(name)) return;
  guard(fn);
}
$$('[data-action]').forEach((b) => b.addEventListener('click', () => runAction(b.dataset.action)));
$$('[data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
api.onMenu(runAction);

$('#zoom').addEventListener('change', (e) => (e.target.value === 'fit' ? setZoom(0, 'fit') : setZoom(Number(e.target.value))));
$('#pageInput').addEventListener('change', (e) => {
  const n = Math.max(1, Math.min(state.views.length, Number(e.target.value) || 1));
  setCurrent(n - 1);
  scrollToPage(n - 1);
});
$('#viewer').addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey || !state.doc) return;
    e.preventDefault();
    zoomStep(e.deltaY < 0 ? 1 : -1);
  },
  { passive: false }
);
window.addEventListener('resize', () => {
  if (state.doc && state.zoomMode === 'fit' && !isOrganizing()) setZoom(0, 'fit');
});
document.addEventListener('keydown', (e) => {
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (anyModalOpen()) {
    if (e.key === 'Escape') $$('.modal').forEach((m) => m.id !== 'pwOpenModal' && m.classList.add('hidden'));
    return;
  }
  if (!state.doc) return;
  if (isOrganizing()) {
    if (e.key === 'Delete') guard(orgActions.delete);
    if (e.key === 'Escape') closeOrganizer();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      org.selected = new Set(state.pages.map((_, i) => i));
      buildOrganizer();
    }
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected) {
    e.preventDefault();
    deleteSelected();
  } else if (e.key === 'Escape') {
    select(null);
    setTool('select');
  } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
    const map = { v: 'select', h: 'highlight', t: 'text', d: 'ink', s: 'signature', k: 'stamp' };
    if (map[e.key.toLowerCase()]) setTool(map[e.key.toLowerCase()]);
  }
});

// Drag & drop files
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (![...e.dataTransfer.types].includes('Files')) return;
  dragDepth++;
  document.body.classList.add('dragging');
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove('dragging');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) =>
  guard(async () => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    const all = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    const imagePaths = all.filter((p) => IMAGE_RE.test(p));
    const paths = all.filter((p) => p.toLowerCase().endsWith('.pdf'));
    if (imagePaths.length && !paths.length) {
      if (!$('#imgModal').classList.contains('hidden')) await addImageFiles(await api.readPaths(imagePaths));
      else await openImagesDialog(await api.readPaths(imagePaths));
      return;
    }
    if (!paths.length) return;
    const files = await api.readPaths(paths);
    if (state.doc) {
      const r = await api.confirm({ message: 'What would you like to do with the dropped file(s)?', buttons: ['Add to the end of this document', 'Open as a new document', 'Cancel'] });
      if (r === 0) {
        const plain = [];
        for (const f of files) {
          const opened = await decryptIfNeeded(f.data, f.name);
          if (!opened) return;
          plain.push(opened.bytes);
        }
        pushHistory();
        for (const bytes of plain) {
          const at = state.pages.length;
          const n = await ops.insertDocument(state.doc, bytes, at);
          state.pages.splice(at, 0, ...newPageEntries(n));
        }
        await commitDoc();
        toast('Added to the end of the document.');
        return;
      }
      if (r !== 1) return;
    }
    await openFiles(files);
  })
);

api.onOpenPaths((paths) => guard(async () => openFiles(await api.readPaths(paths))));

// ---------- Start ----------
document.body.dataset.tool = 'select';
updateEnabled();
updateTitle();
guard(async () => {
  const pending = await api.takePendingPaths();
  if (pending.length) await openFiles(await api.readPaths(pending));
});
