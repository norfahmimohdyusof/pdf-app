// Ujian asas untuk operasi PDF. Jalankan: npm test
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createOps, parsePageRange, displayAxes } from '../src/renderer/pdf-ops.mjs';

const require = createRequire(import.meta.url);
const PDFLib = require('pdf-lib');
const ops = createOps(PDFLib);
const { PDFDocument, StandardFonts } = PDFLib;

async function makePdf(n, label) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < n; i++) {
    const p = doc.addPage([300, 400]);
    p.drawText(`${label}${i + 1}`, { x: 20, y: 360, size: 20, font });
  }
  return doc.save();
}

async function makeForm() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 400]);
  const form = doc.getForm();
  const t = form.createTextField('nama');
  t.addToPage(page, { x: 20, y: 300, width: 200, height: 24 });
  const c = form.createCheckBox('setuju');
  c.addToPage(page, { x: 20, y: 250, width: 16, height: 16 });
  return doc.save();
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('  ✓', name);
}

await test('parsePageRange', () => {
  assert.deepEqual(parsePageRange('1-3, 5', 6), [0, 1, 2, 4]);
  assert.deepEqual(parsePageRange('4-', 6), [3, 4, 5]);
  assert.throws(() => parsePageRange('7', 6));
  assert.throws(() => parsePageRange('abc', 6));
});

await test('displayAxes', () => {
  assert.deepEqual(displayAxes(0).down, [0, -1]);
  assert.deepEqual(displayAxes(-90), displayAxes(270));
});

await test('putar, padam, alih halaman', async () => {
  const doc = await ops.load(await makePdf(3, 'A'));
  ops.rotatePage(doc, 0, 90);
  ops.rotatePage(doc, 0, 90);
  ops.rotatePage(doc, 1, -90);
  assert.equal(doc.getPage(0).getRotation().angle, 180);
  assert.equal(doc.getPage(1).getRotation().angle, 270);
  ops.movePage(doc, 0, 2);
  assert.equal(doc.getPage(2).getRotation().angle, 180);
  ops.removePage(doc, 0);
  assert.equal(doc.getPageCount(), 2);
  const re = await ops.load(await doc.save());
  assert.equal(re.getPageCount(), 2);
  assert.equal(re.getPage(1).getRotation().angle, 180);
});

await test('tidak boleh padam halaman terakhir', async () => {
  const doc = await ops.load(await makePdf(1, 'A'));
  assert.throws(() => ops.removePage(doc, 0));
});

await test('gabung dan sisip', async () => {
  const merged = await ops.mergeAll([await makePdf(2, 'A'), await makePdf(3, 'B')]);
  assert.equal(merged.getPageCount(), 5);
  const n = await ops.insertDocument(merged, await makePdf(1, 'C'), 1);
  assert.equal(n, 1);
  assert.equal(merged.getPageCount(), 6);
});

await test('ekstrak halaman', async () => {
  const doc = await ops.load(await makePdf(5, 'A'));
  const out = await ops.extractPages(doc, parsePageRange('2-4', 5));
  assert.equal(out.getPageCount(), 3);
});

await test('ratakan anotasi (semua jenis, semua putaran)', async () => {
  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const bytes = await makePdf(4, 'A');
  const annots = [0, 90, 180, 270].map((rot) => [
    { type: 'highlight', x: 10, y: 10, w: 100, h: 20, color: '#ffd54a' },
    { type: 'ink', points: [[10, 10], [50, 60], [90, 20]], color: '#1e3a8a', width: 2 },
    { type: 'text', x: 50, y: 300, text: 'Hai dunia\nbaris dua — ✓', size: 12, color: '#111111', rot },
    { type: 'image', x: 50, y: 200, w: 80, h: 30, dataUrl: png1x1, rot },
  ]);
  const out = await ops.buildOutput(bytes, annots);
  const re = await ops.load(out);
  assert.equal(re.getPageCount(), 4);
  assert.ok(out.length > bytes.length);
});

await test('isi borang', async () => {
  const doc = await ops.load(await makeForm());
  const fields = ops.listFormFields(doc);
  assert.deepEqual(fields.map((f) => f.type), ['text', 'checkbox']);
  ops.setFormField(doc, 'nama', 'Fahmi');
  ops.setFormField(doc, 'setuju', true);
  const re = await ops.load(await doc.save());
  const f2 = ops.listFormFields(re);
  assert.equal(f2[0].value, 'Fahmi');
  assert.equal(f2[1].value, true);
});

console.log(`\n${passed} ujian lulus`);
