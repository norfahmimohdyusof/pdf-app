// Operasi PDF tulen (tanpa UI) menggunakan pdf-lib.
// PDFLib disuntik supaya modul ini boleh diuji dalam Node dan digunakan dalam Electron.

/** Vektor arah "kanan" dan "bawah" paparan dalam ruang pengguna PDF untuk putaran halaman tertentu. */
export function displayAxes(rotation) {
  switch (((rotation % 360) + 360) % 360) {
    case 90: return { right: [0, 1], down: [1, 0] };
    case 180: return { right: [-1, 0], down: [0, 1] };
    case 270: return { right: [0, -1], down: [-1, 0] };
    default: return { right: [1, 0], down: [0, -1] };
  }
}

export function hexToRgb01(hex) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** Tukar teks julat seperti "1-3, 5, 8-" kepada indeks halaman berasaskan 0. */
export function parsePageRange(text, pageCount) {
  const out = [];
  const parts = String(text).split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('Julat halaman kosong.');
  for (const part of parts) {
    const m = part.match(/^(\d*)\s*-\s*(\d*)$/);
    let a;
    let b;
    if (m) {
      a = m[1] ? parseInt(m[1], 10) : 1;
      b = m[2] ? parseInt(m[2], 10) : pageCount;
    } else if (/^\d+$/.test(part)) {
      a = b = parseInt(part, 10);
    } else {
      throw new Error(`Julat tidak sah: "${part}"`);
    }
    if (a < 1 || b > pageCount || a > b) throw new Error(`Julat di luar had: "${part}" (dokumen ada ${pageCount} halaman)`);
    for (let i = a; i <= b; i++) out.push(i - 1);
  }
  return out;
}

export function createOps(PDFLib) {
  const { PDFDocument, degrees, rgb, StandardFonts, BlendMode, LineCapStyle } = PDFLib;

  async function load(bytes) {
    return PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  }

  function rotatePage(doc, index, delta) {
    const page = doc.getPage(index);
    const cur = page.getRotation().angle || 0;
    page.setRotation(degrees((((cur + delta) % 360) + 360) % 360));
  }

  function removePage(doc, index) {
    if (doc.getPageCount() <= 1) throw new Error('Dokumen mesti ada sekurang-kurangnya satu halaman.');
    doc.removePage(index);
  }

  function movePage(doc, from, to) {
    if (from === to) return;
    const page = doc.getPage(from);
    doc.removePage(from);
    doc.insertPage(to, page);
  }

  /** Sisip semua halaman dari dokumen lain pada kedudukan `at`. Pulangkan bilangan halaman disisip. */
  async function insertDocument(doc, otherBytes, at) {
    const other = await load(otherBytes);
    const copied = await doc.copyPages(other, other.getPageIndices());
    copied.forEach((p, i) => doc.insertPage(at + i, p));
    return copied.length;
  }

  async function extractPages(doc, indices) {
    const out = await PDFDocument.create();
    const copied = await out.copyPages(doc, indices);
    copied.forEach((p) => out.addPage(p));
    return out;
  }

  async function mergeAll(byteList) {
    const out = await PDFDocument.create();
    for (const bytes of byteList) await insertDocument(out, bytes, out.getPageCount());
    return out;
  }

  function sanitizeForFont(font, text) {
    let s = '';
    for (const ch of text) {
      try {
        font.encodeText(ch);
        s += ch;
      } catch {
        s += '?';
      }
    }
    return s;
  }

  function dataUrlToBytes(dataUrl) {
    const b64 = dataUrl.split(',')[1];
    if (typeof atob === 'function') {
      const bin = atob(b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return arr;
    }
    return Uint8Array.from(Buffer.from(b64, 'base64'));
  }

  /**
   * Lukis (ratakan) anotasi ke dalam halaman. `annotsPerPage[i]` ialah senarai anotasi halaman i.
   * Koordinat anotasi dalam ruang pengguna PDF (y ke atas).
   */
  async function flattenAnnotations(doc, annotsPerPage) {
    let font = null;
    const imageCache = new Map();
    for (let i = 0; i < annotsPerPage.length; i++) {
      const annots = annotsPerPage[i] || [];
      if (!annots.length) continue;
      const page = doc.getPage(i);
      for (const a of annots) {
        if (a.type === 'highlight') {
          const [r, g, b] = hexToRgb01(a.color || '#ffd54a');
          page.drawRectangle({ x: a.x, y: a.y, width: a.w, height: a.h, color: rgb(r, g, b), opacity: 0.4, blendMode: BlendMode.Multiply });
        } else if (a.type === 'ink') {
          const [r, g, b] = hexToRgb01(a.color || '#1e3a8a');
          for (let k = 1; k < a.points.length; k++) {
            const [x1, y1] = a.points[k - 1];
            const [x2, y2] = a.points[k];
            page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: a.width || 2, color: rgb(r, g, b), lineCap: LineCapStyle.Round });
          }
        } else if (a.type === 'text') {
          if (!font) font = await doc.embedFont(StandardFonts.Helvetica);
          const [r, g, b] = hexToRgb01(a.color || '#111111');
          const { down } = displayAxes(a.rot || 0);
          const size = a.size || 14;
          const lines = String(a.text || '').split('\n');
          lines.forEach((line, li) => {
            const off = size * 0.85 + li * size * 1.2;
            page.drawText(sanitizeForFont(font, line), {
              x: a.x + down[0] * off,
              y: a.y + down[1] * off,
              size,
              font,
              color: rgb(r, g, b),
              rotate: degrees(a.rot || 0),
            });
          });
        } else if (a.type === 'image') {
          let img = imageCache.get(a.dataUrl);
          if (!img) {
            const bytes = dataUrlToBytes(a.dataUrl);
            img = a.dataUrl.startsWith('data:image/png') ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
            imageCache.set(a.dataUrl, img);
          }
          const { down } = displayAxes(a.rot || 0);
          page.drawImage(img, {
            x: a.x + down[0] * a.h,
            y: a.y + down[1] * a.h,
            width: a.w,
            height: a.h,
            rotate: degrees(a.rot || 0),
          });
        }
      }
    }
  }

  /** Senarai medan borang yang boleh diisi. */
  function listFormFields(doc) {
    let form;
    try {
      form = doc.getForm();
    } catch {
      return [];
    }
    return form.getFields().map((f) => {
      const name = f.getName();
      const kind = f.constructor.name;
      const base = { name, kind, readOnly: f.isReadOnly() };
      try {
        if (kind === 'PDFTextField') return { ...base, type: 'text', value: f.getText() || '', multiline: f.isMultiline() };
        if (kind === 'PDFCheckBox') return { ...base, type: 'checkbox', value: f.isChecked() };
        if (kind === 'PDFDropdown') return { ...base, type: 'select', value: (f.getSelected() || [])[0] || '', options: f.getOptions() };
        if (kind === 'PDFOptionList') return { ...base, type: 'select', value: (f.getSelected() || [])[0] || '', options: f.getOptions() };
        if (kind === 'PDFRadioGroup') return { ...base, type: 'radio', value: f.getSelected() || '', options: f.getOptions() };
      } catch {
        /* medan rosak: abaikan */
      }
      return { ...base, type: 'unsupported' };
    });
  }

  function setFormField(doc, name, value) {
    const form = doc.getForm();
    const f = form.getField(name);
    const kind = f.constructor.name;
    if (kind === 'PDFTextField') f.setText(String(value));
    else if (kind === 'PDFCheckBox') (value ? f.check() : f.uncheck());
    else if (kind === 'PDFDropdown' || kind === 'PDFOptionList') f.select(String(value));
    else if (kind === 'PDFRadioGroup') f.select(String(value));
    else throw new Error('Jenis medan tidak disokong');
  }

  /** Hasilkan bait PDF akhir: salin dokumen, ratakan anotasi, simpan. */
  async function buildOutput(bytes, annotsPerPage) {
    const copy = await load(bytes);
    if (annotsPerPage.some((a) => a && a.length)) await flattenAnnotations(copy, annotsPerPage);
    return copy.save();
  }

  return { load, rotatePage, removePage, movePage, insertDocument, extractPages, mergeAll, flattenAnnotations, listFormFields, setFormField, buildOutput };
}
