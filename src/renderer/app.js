// Antara muka utama Helaian PDF.
import * as pdfjsLib from '../../node_modules/pdfjs-dist/build/pdf.mjs';
import * as PDFLib from '../../node_modules/pdf-lib/dist/pdf-lib.esm.js';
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
let nextPageId = 1;

const state = {
  filePath: null,
  fileName: '',
  dirty: false,
  doc: null, // PDFDocument (pdf-lib) — sumber kebenaran untuk struktur
  bytes: null, // bait semasa dokumen (tanpa anotasi)
  pages: [], // [{ id, annots: [] }] selari dengan halaman dokumen
  pdf: null, // dokumen pdf.js untuk paparan
  views: [], // [{ page, el, canvas, overlay, viewport, rendered, task }]
  scale: 1,
  zoomMode: 'fit',
  current: 0,
  tool: 'select',
  selected: null, // { page, index }
  history: [],
  search: { query: '', hits: [], pos: -1 },
};

window.__isDirty = () => state.dirty;

// ---------- Utiliti ----------
let toastTimer = null;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = isError ? 'error' : '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), isError ? 6000 : 2800);
}
function setStatus(msg) {
  $('#status').textContent = msg || '';
}
async function guard(fn) {
  try {
    await fn();
  } catch (err) {
    console.error(err);
    toast(err && err.message ? err.message : String(err), true);
  }
}
function updateTitle() {
  const name = state.fileName || 'Tiada dokumen';
  api.setTitle(`${state.dirty ? '• ' : ''}${name} — Helaian PDF`);
  $('#fileName').textContent = state.doc ? `${state.fileName}${state.dirty ? ' (belum disimpan)' : ''}` : '';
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
  return (name || 'dokumen').replace(/\.pdf$/i, '');
}

// ---------- Sejarah (buat asal) ----------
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
  if (!h) return toast('Tiada lagi untuk dibuat asal.');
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

// ---------- Memuat dokumen ----------
async function confirmDiscard() {
  if (!state.dirty) return true;
  const r = await api.confirm({ message: 'Ada perubahan yang belum disimpan.', detail: 'Buang perubahan dan teruskan?', buttons: ['Buang perubahan', 'Batal'] });
  return r === 0;
}

async function loadDocument(bytes, filePath, fileName, dirty = false) {
  const doc = await ops.load(bytes);
  state.doc = doc;
  state.bytes = bytes;
  state.filePath = filePath;
  state.fileName = fileName;
  state.pages = doc.getPages().map(() => ({ id: nextPageId++, annots: [] }));
  state.history = [];
  state.selected = null;
  state.current = 0;
  state.search = { query: '', hits: [], pos: -1 };
  $('#search').value = '';
  state.dirty = dirty;
  await refresh({ resetScroll: true });
  updateTitle();
}

async function openFiles(files, { merge = false } = {}) {
  if (!files.length) return;
  if (!(await confirmDiscard())) return;
  if (files.length === 1 && !merge) {
    await loadDocument(files[0].data, files[0].path, files[0].name);
    toast(`Dibuka: ${files[0].name}`);
  } else {
    const merged = await ops.mergeAll(files.map((f) => f.data));
    const bytes = await merged.save();
    await loadDocument(bytes, null, 'Gabungan.pdf', true);
    toast(`${files.length} fail digabungkan menjadi ${merged.getPageCount()} halaman.`);
  }
}

async function closeDocument() {
  if (!(await confirmDiscard())) return;
  if (state.pdf) state.pdf.destroy();
  Object.assign(state, { doc: null, bytes: null, pdf: null, pages: [], views: [], filePath: null, fileName: '', dirty: false, history: [], selected: null });
  $('#pages').innerHTML = '';
  $('#thumbs').innerHTML = '';
  $('#formPanel').innerHTML = '';
  updateEnabled();
  updateTitle();
}

/** Simpan perubahan struktur dalam state.doc ke state.bytes dan papar semula. */
async function commitDoc() {
  state.bytes = await state.doc.save();
  markDirty();
  await refresh();
}

// ---------- Paparan halaman ----------
const pageObserver = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const i = Number(e.target.dataset.index);
      renderPage(i);
    }
  },
  { root: $('#viewer'), rootMargin: '600px 0px' }
);
const thumbObserver = new IntersectionObserver(
  (entries) => {
    for (const e of entries) if (e.isIntersecting) renderThumb(Number(e.target.dataset.index));
  },
  { root: $('#thumbs'), rootMargin: '300px 0px' }
);

async function refresh({ resetScroll = false } = {}) {
  const viewer = $('#viewer');
  const keepPage = Math.min(state.current, state.pages.length - 1);
  if (state.pdf) state.pdf.destroy();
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
}

function fitScale(pages) {
  const maxW = Math.max(...pages.map((p) => p.getViewport({ scale: 1 }).width));
  const avail = $('#viewer').clientWidth - 60;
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
    if (cur.offsetTop < panel.scrollTop || cur.offsetTop + cur.offsetHeight > panel.scrollTop + panel.clientHeight) {
      panel.scrollTop = cur.offsetTop - 10;
    }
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

// ---------- Gambar kecil (thumbnail) ----------
let dragFrom = null;
function buildThumbs() {
  const panel = $('#thumbs');
  panel.innerHTML = '';
  state.views.forEach((v, i) => {
    const t = document.createElement('div');
    t.className = 'thumb';
    t.dataset.index = i;
    t.draggable = true;
    const vp = v.page.getViewport({ scale: 1 });
    const s = 130 / Math.max(vp.width, vp.height);
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width * s);
    c.height = Math.floor(vp.height * s);
    const num = document.createElement('div');
    num.className = 'num';
    num.textContent = i + 1;
    t.append(c, num);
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
async function renderThumb(i) {
  const t = $(`.thumb[data-index="${i}"]`);
  const v = state.views[i];
  if (!t || !v || t.dataset.done) return;
  t.dataset.done = '1';
  const c = t.querySelector('canvas');
  const vp1 = v.page.getViewport({ scale: 1 });
  const vp = v.page.getViewport({ scale: c.width / vp1.width });
  try {
    await v.page.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp }).promise;
  } catch {
    delete t.dataset.done;
  }
}

// ---------- Operasi halaman ----------
async function rotateCurrent(delta) {
  pushHistory();
  ops.rotatePage(state.doc, state.current, delta);
  await commitDoc();
}
async function deleteCurrent() {
  if (state.pages.length <= 1) return toast('Dokumen mesti ada sekurang-kurangnya satu halaman.', true);
  const r = await api.confirm({ message: `Padam halaman ${state.current + 1}?`, buttons: ['Padam', 'Batal'] });
  if (r !== 0) return;
  pushHistory();
  ops.removePage(state.doc, state.current);
  state.pages.splice(state.current, 1);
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
  toast(`Halaman ${from + 1} dialih ke kedudukan ${to + 1}.`);
}
async function insertPdf() {
  const files = await api.openDialog({ multi: true, title: 'Pilih PDF untuk digabungkan' });
  if (!files.length) return;
  pushHistory();
  let at = state.current + 1;
  let total = 0;
  for (const f of files) {
    const n = await ops.insertDocument(state.doc, f.data, at);
    state.pages.splice(at, 0, ...Array.from({ length: n }, () => ({ id: nextPageId++, annots: [] })));
    at += n;
    total += n;
  }
  await commitDoc();
  toast(`${total} halaman disisipkan selepas halaman ${state.current + 1}.`);
}

function openModal(id) {
  $(id).classList.remove('hidden');
}
function closeModal(id) {
  $(id).classList.add('hidden');
}
$$('[data-modal-cancel]').forEach((b) => b.addEventListener('click', () => b.closest('.modal').classList.add('hidden')));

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
  const split = $('#extractSplit').checked;
  const remove = $('#extractRemove').checked;
  if (remove && indices.length >= state.pages.length) throw new Error('Tidak boleh buang semua halaman dari dokumen semasa.');
  const full = await ops.load(await ops.buildOutput(state.bytes, state.pages.map((p) => p.annots)));
  const target = await api.saveDialog({ defaultName: `${baseName(state.fileName)}-ekstrak.pdf` });
  if (!target) return;
  closeModal('#extractModal');
  if (split) {
    const base = target.replace(/\.pdf$/i, '');
    for (const i of indices) {
      const out = await ops.extractPages(full, [i]);
      await api.writeFile(`${base}-hal${i + 1}.pdf`, await out.save());
    }
    toast(`${indices.length} fail disimpan (${base}-halN.pdf).`);
  } else {
    const out = await ops.extractPages(full, indices);
    await api.writeFile(target, await out.save());
    toast(`${indices.length} halaman diekstrak.`);
  }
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

// ---------- Simpan ----------
async function save(asNew = false) {
  if (!state.doc) return;
  commitActiveEditor();
  let target = state.filePath;
  if (asNew || !target) {
    target = await api.saveDialog({ defaultName: state.fileName || 'dokumen.pdf' });
    if (!target) return;
  }
  setStatus('Menyimpan…');
  const out = await ops.buildOutput(state.bytes, state.pages.map((p) => p.annots));
  await api.writeFile(target, out);
  state.filePath = target;
  state.fileName = target.split(/[\\/]/).pop();
  state.dirty = false;
  updateTitle();
  setStatus('');
  toast('Disimpan.');
}

// ---------- Anotasi ----------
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
  const annots = state.pages[i].annots;
  const rot = pageRotation(i);
  annots.forEach((a, idx) => {
    let el;
    if (a.type === 'highlight') {
      const [x1, y1, x2, y2] = view.viewport.convertToViewportRectangle([a.x, a.y, a.x + a.w, a.y + a.h]);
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
        del.title = 'Padam anotasi (Delete)';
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

// Interaksi penunjuk pada lapisan anotasi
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
    placeSignature(i, x, y);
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
      const grow = (x - g.start[0]) / state.scale;
      const w = Math.max(20, g.orig.w + grow);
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
  const ov = el.closest('.overlay');
  const i = Number(ov.dataset.index);
  const idx = Number(el.dataset.idx);
  const a = state.pages[i].annots[idx];
  const [vx, vy] = toView(i, a.x, a.y);
  openTextEditor(i, vx, vy, idx);
});

// Penyunting teks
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
  ov.append(ta);
  if (existing) {
    existing.hidden = true;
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
    delete a.hidden;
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

// ---------- Tandatangan ----------
function placeSignature(i, x, y) {
  const dataUrl = localStorage.getItem(SIG_KEY);
  if (!dataUrl) return openSignatureModal();
  const img = new Image();
  img.onload = () => {
    const w = 160;
    const h = (img.height / img.width) * w;
    const [px, py] = toPdf(i, x - (w * state.scale) / 2, y - (h * state.scale) / 2);
    addAnnot(i, { type: 'image', x: px, y: py, w, h, dataUrl, rot: pageRotation(i) });
    setTool('select');
    state.selected = { page: i, index: state.pages[i].annots.length - 1 };
    renderOverlay(i);
    toast('Tandatangan diletakkan. Seret untuk alih, tarik bulatan untuk ubah saiz.');
  };
  img.src = dataUrl;
}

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
  sigCtx.lineWidth = 2.5;
  sigCtx.lineCap = 'round';
  sigCtx.lineJoin = 'round';
  sigCtx.strokeStyle = '#1e3a8a';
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
$('#sigUpload').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    sigUploadUrl = reader.result;
    const img = $('#sigUploadPreview');
    img.src = sigUploadUrl;
    img.classList.remove('hidden');
  };
  reader.readAsDataURL(f);
});

/** Potong ruang kosong di sekeliling kanvas dan pulangkan PNG. */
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
    if (!sigHasInk) throw new Error('Sila lukis tandatangan dahulu.');
    return trimCanvas(sigCanvas);
  }
  if (sigTab === 'type') {
    const name = $('#sigTypeInput').value.trim();
    if (!name) throw new Error('Sila taip nama anda.');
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
  if (!sigUploadUrl) throw new Error('Sila pilih imej tandatangan.');
  const img = await new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = () => rej(new Error('Imej tidak dapat dibaca.'));
    im.src = sigUploadUrl;
  });
  const c = document.createElement('canvas');
  const s = Math.min(1, 1200 / img.width);
  c.width = Math.round(img.width * s);
  c.height = Math.round(img.height * s);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/png');
}
$('#sigUse').addEventListener('click', () =>
  guard(async () => {
    const url = await buildSignature();
    if (!url) throw new Error('Tandatangan kosong.');
    localStorage.setItem(SIG_KEY, url);
    closeModal('#sigModal');
    if (state.tool !== 'signature') setTool('signature');
    toast('Klik pada halaman untuk meletakkan tandatangan.');
  })
);

// ---------- Carian ----------
async function runSearch(query) {
  const q = query.trim().toLowerCase();
  state.search = { query: q, hits: [], pos: -1 };
  if (!q) {
    renderAllOverlays();
    setStatus('');
    return;
  }
  setStatus('Mencari…');
  for (let i = 0; i < state.views.length; i++) {
    const tc = await state.views[i].page.getTextContent();
    tc.items.forEach((item) => {
      if (item.str && item.str.toLowerCase().includes(q)) state.search.hits.push({ page: i, item });
    });
  }
  renderAllOverlays();
  if (!state.search.hits.length) setStatus(`Tiada padanan untuk "${query}"`);
}
function nextHit(dir = 1) {
  const s = state.search;
  if (!s.hits.length) return;
  s.pos = (s.pos + dir + s.hits.length) % s.hits.length;
  const h = s.hits[s.pos];
  setStatus(`Padanan ${s.pos + 1} daripada ${s.hits.length} (halaman ${h.page + 1})`);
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
    const width = h.item.width * state.scale;
    const el = document.createElement('div');
    el.className = `search-hit${k === s.pos ? ' active' : ''}`;
    Object.assign(el.style, {
      left: `${tx[4]}px`,
      top: `${tx[5] - fontH}px`,
      width: `${width}px`,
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

// ---------- Panel borang ----------
function renderFormPanel() {
  const panel = $('#formPanel');
  panel.innerHTML = '';
  const fields = state.doc ? ops.listFormFields(state.doc) : [];
  const usable = fields.filter((f) => f.type !== 'unsupported');
  if (!usable.length) {
    panel.innerHTML = '<div class="empty">Dokumen ini tiada medan borang yang boleh diisi.</div>';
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

// ---------- Tindakan & pintasan ----------
const actions = {
  open: async () => openFiles(await api.openDialog({ multi: false })),
  openMerge: async () => {
    const files = await api.openDialog({ multi: true, title: 'Pilih beberapa PDF untuk digabungkan' });
    if (files.length) await openFiles(files, { merge: true });
  },
  save: () => save(false),
  saveAs: () => save(true),
  close: closeDocument,
  undo,
  insert: insertPdf,
  extract: async () => state.doc && openExtract(),
  rotateLeft: () => state.doc && rotateCurrent(-90),
  rotateRight: () => state.doc && rotateCurrent(90),
  deletePage: () => state.doc && deleteCurrent(),
  zoomIn: () => zoomStep(1),
  zoomOut: () => zoomStep(-1),
  fitWidth: () => setZoom(0, 'fit'),
  find: () => {
    $('#search').focus();
    $('#search').select();
  },
};
function runAction(name) {
  const fn = actions[name];
  if (!fn) return;
  if (!state.doc && !['open', 'openMerge'].includes(name)) return;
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
  if (state.doc && state.zoomMode === 'fit') setZoom(0, 'fit');
});
document.addEventListener('keydown', (e) => {
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (!$('#sigModal').classList.contains('hidden') || !$('#extractModal').classList.contains('hidden')) {
    if (e.key === 'Escape') $$('.modal').forEach((m) => m.classList.add('hidden'));
    return;
  }
  if (!state.doc) return;
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected) {
    e.preventDefault();
    deleteSelected();
  } else if (e.key === 'Escape') {
    select(null);
    setTool('select');
  } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
    const map = { v: 'select', h: 'highlight', t: 'text', d: 'ink', s: 'signature' };
    if (map[e.key.toLowerCase()]) setTool(map[e.key.toLowerCase()]);
  }
});

// Seret & lepas fail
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
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter((p) => p && p.toLowerCase().endsWith('.pdf'));
    if (!paths.length) return;
    const files = await api.readPaths(paths);
    if (state.doc) {
      const r = await api.confirm({ message: 'Apa yang perlu dibuat dengan fail ini?', buttons: ['Gabung ke dokumen ini', 'Buka sebagai dokumen baru', 'Batal'] });
      if (r === 0) {
        pushHistory();
        let at = state.pages.length;
        for (const f of files) {
          const n = await ops.insertDocument(state.doc, f.data, at);
          state.pages.splice(at, 0, ...Array.from({ length: n }, () => ({ id: nextPageId++, annots: [] })));
          at += n;
        }
        await commitDoc();
        toast('Fail digabungkan di hujung dokumen.');
        return;
      }
      if (r !== 1) return;
    }
    await openFiles(files, { merge: files.length > 1 });
  })
);

api.onOpenPaths((paths) => guard(async () => openFiles(await api.readPaths(paths))));

// ---------- Mula ----------
document.body.dataset.tool = 'select';
updateEnabled();
updateTitle();
guard(async () => {
  const pending = await api.takePendingPaths();
  if (pending.length) await openFiles(await api.readPaths(pending));
});
