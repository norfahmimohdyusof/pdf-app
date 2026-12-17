// Pure PDF operations (no UI) built on @cantoo/pdf-lib (a pdf-lib fork with encryption support).
// PDFLib is injected so this module can be tested in Node and used in Electron.

/** Display "right" and "down" unit vectors in PDF user space for a given page rotation. */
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

/** Parse a range such as "1-3, 5, 8-" into 0-based page indices. */
export function parsePageRange(text, pageCount) {
  const out = [];
  const parts = String(text).split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('Page range is empty.');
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
      throw new Error(`Invalid range: "${part}"`);
    }
    if (a < 1 || b > pageCount || a > b) throw new Error(`Range out of bounds: "${part}" (document has ${pageCount} pages)`);
    for (let i = a; i <= b; i++) out.push(i - 1);
  }
  return out;
}

export function createOps(PDFLib) {
  const { PDFDocument, degrees, rgb, StandardFonts, BlendMode, LineCapStyle } = PDFLib;

  /**
   * Load a document. Without a password, encrypted files load undecrypted (check `doc.isEncrypted`).
   * With a password, the document is decrypted; a wrong password throws.
   */
  async function load(bytes, password) {
    if (password !== undefined) {
      const doc = await PDFDocument.load(bytes, { password, updateMetadata: false });
      removeOrphanEncryptDict(doc);
      return doc;
    }
    return PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  }

  /** After decryption the old /Encrypt dictionary may linger as an orphan object; drop it so saved files are clean. */
  function removeOrphanEncryptDict(doc) {
    const { PDFDict, PDFName } = PDFLib;
    for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFDict && obj.get(PDFName.of('Filter')) === PDFName.of('Standard') && obj.has(PDFName.of('O')) && obj.has(PDFName.of('U'))) {
        doc.context.delete(ref);
      }
    }
  }

  /** Try to open an encrypted document with an empty password (common for "owner-only" restrictions). */
  async function tryEmptyPassword(bytes) {
    try {
      return await load(bytes, '');
    } catch {
      return null;
    }
  }

  function insertBlankPage(doc, at) {
    const ref = doc.getPageCount() ? doc.getPage(Math.max(0, Math.min(at, doc.getPageCount()) - 1)) : null;
    const size = ref ? [ref.getWidth(), ref.getHeight()] : [595.28, 841.89];
    doc.insertPage(at, size);
  }

  function rotatePage(doc, index, delta) {
    const page = doc.getPage(index);
    const cur = page.getRotation().angle || 0;
    page.setRotation(degrees((((cur + delta) % 360) + 360) % 360));
  }

  function removePage(doc, index) {
    if (doc.getPageCount() <= 1) throw new Error('A document must have at least one page.');
    doc.removePage(index);
  }

  function movePage(doc, from, to) {
    if (from === to) return;
    // Move the page node in the page tree without deleting the page object
    // (removePage() deletes the object, so it cannot be re-inserted).
    const page = doc.getPage(from);
    doc.catalog.removeLeafNode(from);
    const parentRef = doc.catalog.insertLeafNode(page.ref, to);
    page.node.setParent(parentRef);
    doc.pageCache.invalidate();
  }

  /** Insert all pages of another document at position `at`. Returns the number of pages inserted. */
  async function insertDocument(doc, otherBytes, at, password) {
    const other = await load(otherBytes, password);
    if (other.isEncrypted && password === undefined) {
      const open = await tryEmptyPassword(otherBytes);
      if (!open) throw new Error('One of the files is password protected. Open it on its own first.');
      return insertDocument(doc, otherBytes, at, '');
    }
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
   * Draw (flatten) annotations into the pages. `annotsPerPage[i]` is the annotation list of page i.
   * Annotation coordinates are in PDF user space (y up).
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

  /** List fillable form fields. */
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
        /* broken field: skip */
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
    else throw new Error('Unsupported field type');
  }

  /**
   * Produce the final PDF bytes: copy the document, flatten annotations, optionally encrypt, save.
   * `security` = { userPassword, ownerPassword, permissions } or null.
   */
  async function buildOutput(bytes, annotsPerPage, security = null) {
    const copy = await load(bytes);
    if (annotsPerPage.some((a) => a && a.length)) await flattenAnnotations(copy, annotsPerPage);
    if (security && security.userPassword) {
      copy.encrypt({
        userPassword: security.userPassword,
        ownerPassword: security.ownerPassword || security.userPassword,
        permissions: security.permissions || { printing: 'highResolution', modifying: true, copying: true, annotating: true, fillingForms: true, contentAccessibility: true, documentAssembly: true },
      });
    }
    return copy.save();
  }

  const PAGE_SIZES = { A4: [595.28, 841.89], Letter: [612, 792] };

  /**
   * Build a PDF from images. `images` = [{ bytes, type: 'png' | 'jpg', name }].
   * options: { pageSize: 'fit' | 'A4' | 'Letter', margin: points, orientation: 'auto' | 'portrait' | 'landscape' }
   * With 'fit', each page is exactly the image size (1 px = 0.75 pt, i.e. 96 dpi).
   */
  async function imagesToPdf(images, { pageSize = 'fit', margin = 0, orientation = 'auto' } = {}) {
    const doc = await PDFDocument.create();
    for (const im of images) {
      const img = im.type === 'png' ? await doc.embedPng(im.bytes) : await doc.embedJpg(im.bytes);
      const iw = img.width * 0.75;
      const ih = img.height * 0.75;
      let pw;
      let ph;
      if (pageSize === 'fit') {
        pw = iw + margin * 2;
        ph = ih + margin * 2;
      } else {
        const [a, b] = PAGE_SIZES[pageSize] || PAGE_SIZES.A4;
        const landscape = orientation === 'landscape' || (orientation === 'auto' && iw > ih);
        [pw, ph] = landscape ? [b, a] : [a, b];
      }
      const availW = pw - margin * 2;
      const availH = ph - margin * 2;
      const s = pageSize === 'fit' ? 1 : Math.min(availW / iw, availH / ih);
      const w = iw * s;
      const h = ih * s;
      const page = doc.addPage([pw, ph]);
      page.drawImage(img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
    }
    return doc;
  }

  return { imagesToPdf, load, tryEmptyPassword, insertBlankPage, rotatePage, removePage, movePage, insertDocument, extractPages, mergeAll, flattenAnnotations, listFormFields, setFormField, buildOutput };
}
