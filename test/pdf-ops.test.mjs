// Basic tests for PDF operations. Run: npm test
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createOps, parsePageRange, displayAxes } from '../src/renderer/pdf-ops.mjs';

const require = createRequire(import.meta.url);
const PDFLib = require('@cantoo/pdf-lib');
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

await test('rotate, delete, move pages', async () => {
  const doc = await ops.load(await makePdf(3, 'A'));
  ops.rotatePage(doc, 0, 90);
  ops.rotatePage(doc, 0, 90);
  ops.rotatePage(doc, 1, -90);
  assert.equal(doc.getPage(0).getRotation().angle, 180);
  assert.equal(doc.getPage(1).getRotation().angle, 270);
  ops.movePage(doc, 0, 2);
  assert.equal(doc.getPageCount(), 3);
  assert.equal(doc.getPages().length, 3);
  assert.equal(doc.getPage(2).getRotation().angle, 180);
  ops.movePage(doc, 2, 0);
  ops.movePage(doc, 0, 2);
  assert.equal(doc.getPage(2).getRotation().angle, 180);
  ops.removePage(doc, 0);
  assert.equal(doc.getPageCount(), 2);
  const re = await ops.load(await doc.save());
  assert.equal(re.getPageCount(), 2);
  assert.equal(re.getPage(1).getRotation().angle, 180);
});

await test('cannot delete the last page', async () => {
  const doc = await ops.load(await makePdf(1, 'A'));
  assert.throws(() => ops.removePage(doc, 0));
});

await test('merge and insert', async () => {
  const merged = await ops.mergeAll([await makePdf(2, 'A'), await makePdf(3, 'B')]);
  assert.equal(merged.getPageCount(), 5);
  const n = await ops.insertDocument(merged, await makePdf(1, 'C'), 1);
  assert.equal(n, 1);
  assert.equal(merged.getPageCount(), 6);
});

await test('extract pages', async () => {
  const doc = await ops.load(await makePdf(5, 'A'));
  const out = await ops.extractPages(doc, parsePageRange('2-4', 5));
  assert.equal(out.getPageCount(), 3);
});

await test('flatten annotations (all types, all rotations)', async () => {
  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const bytes = await makePdf(4, 'A');
  const annots = [0, 90, 180, 270].map((rot) => [
    { type: 'highlight', x: 10, y: 10, w: 100, h: 20, color: '#ffd54a' },
    { type: 'ink', points: [[10, 10], [50, 60], [90, 20]], color: '#1e3a8a', width: 2 },
    { type: 'text', x: 50, y: 300, text: 'Hello world\nline two — ✓', size: 12, color: '#111111', rot },
    { type: 'image', x: 50, y: 200, w: 80, h: 30, dataUrl: png1x1, rot },
  ]);
  const out = await ops.buildOutput(bytes, annots);
  const re = await ops.load(out);
  assert.equal(re.getPageCount(), 4);
  assert.ok(out.length > bytes.length);
});

await test('fill form fields', async () => {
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

await test('encrypt with password and open again', async () => {
  const bytes = await makePdf(2, 'A');
  const out = await ops.buildOutput(bytes, [[], []], { userPassword: 'secret123', permissions: { printing: 'highResolution', copying: false } });
  const locked = await ops.load(out);
  assert.equal(locked.isEncrypted, true);
  assert.equal(await ops.tryEmptyPassword(out), null);
  await assert.rejects(() => ops.load(out, 'wrong'));
  const open = await ops.load(out, 'secret123');
  assert.equal(open.getPageCount(), 2);
  const plain = await ops.load(await open.save());
  assert.equal(plain.isEncrypted, false);
});

await test('insert blank page', async () => {
  const doc = await ops.load(await makePdf(2, 'A'));
  ops.insertBlankPage(doc, 1);
  assert.equal(doc.getPageCount(), 3);
  assert.equal(doc.getPage(1).getWidth(), 300);
});

await test('images to PDF', async () => {
  const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR42mP8z8DwnwEIGAEAFwMB/2iCDhwAAAAASUVORK5CYII=', 'base64'));
  const fit = await ops.imagesToPdf([{ bytes: png, type: 'png' }, { bytes: png, type: 'png' }]);
  assert.equal(fit.getPageCount(), 2);
  assert.equal(fit.getPage(0).getWidth(), 1.5);
  const a4 = await ops.imagesToPdf([{ bytes: png, type: 'png' }], { pageSize: 'A4', margin: 36 });
  assert.equal(Math.round(a4.getPage(0).getWidth()), 842); // wide image -> landscape
  const portrait = await ops.imagesToPdf([{ bytes: png, type: 'png' }], { pageSize: 'A4', orientation: 'portrait' });
  assert.equal(Math.round(portrait.getPage(0).getWidth()), 595);
  assert.ok((await fit.save()).length > 0);
});

console.log(`\n${passed} tests passed`);
