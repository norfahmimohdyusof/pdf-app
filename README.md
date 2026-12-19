# F_PDF

A desktop PDF app for Windows (also runs on macOS and Linux), built with Electron, [pdf.js](https://github.com/mozilla/pdf.js), [@cantoo/pdf-lib](https://github.com/cantoo-scribe/pdf-lib) and [@signpdf](https://github.com/vbuch/node-signpdf).

## Features

| Area | What you can do |
| --- | --- |
| View | Open PDFs (dialog, drag & drop, or double-click a `.pdf` once installed), page thumbnails, zoom (Ctrl + mouse wheel), fit width, go to page |
| Find | Search text; Enter for next match, Shift+Enter for previous |
| Annotate | Highlight areas, add text (double-click to edit), freehand drawing, change colour, move and delete annotations |
| Signature | Draw, type or upload a signature image; place, move and resize it. Remembered for next time |
| Stamps | Ready-made stamps (APPROVED, REJECTED, RECEIVED, PAID, CONFIDENTIAL, COPY, DRAFT, FINAL, VERIFIED, FOR REVIEW) with optional date, custom text stamps, and your own company stamp (cop) image |
| Digital signature | Sign with a certificate-based digital ID (.p12 / .pfx), optional visible signature box. Can also create a self-signed digital ID |
| Password | Protect a PDF with a password (AES-256), optionally restrict printing, copying and editing. Opens password-protected PDFs |
| Forms | Fill PDF form fields (text, checkbox, dropdown, radio) in the **Form** tab |
| Organize | Grid view to select several pages, drag to reorder, rotate, delete, extract, insert blank pages or other PDFs |
| Images to PDF | Convert JPG, PNG, WebP, GIF or BMP images into PDF: combine several images (in any order) into one document, or save each image as its own PDF. A4, Letter or image-sized pages, margins, automatic orientation, and phone photo rotation is respected |
| Merge / split | Merge several PDFs in any order, insert a PDF into the current one, extract or split pages into new files |
| File | Save / Save As, Undo (Ctrl+Z) |

Annotations, signatures and stamps stay editable while the app is open and are drawn into the page (flattened) when you save.

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| Ctrl+O / Ctrl+S / Ctrl+Shift+S | Open / Save / Save As |
| Ctrl+M | Merge PDFs |
| Ctrl+Shift+N | Images to PDF |
| Ctrl+Shift+O | Organize pages |
| Ctrl+Shift+P | Password protection |
| Ctrl+Shift+D | Digital signature |
| Ctrl+Z | Undo |
| Ctrl+F | Find |
| Ctrl+R / Ctrl+Shift+R | Rotate page right / left |
| Ctrl+E | Extract pages |
| V, H, T, D, S, K | Select, Highlight, Text, Draw, Signature, Stamp tools |
| Delete | Delete the selected annotation (or selected pages in Organize) |

## Download (no Node.js needed)

Go to the repository's **Releases** page and download either:

- `F_PDF-Setup-x.y.z.exe`: installer with Start menu and desktop shortcuts, and opens `.pdf` files with F_PDF.
- `F_PDF-Portable-x.y.z.exe`: a single file you can run directly, for example from a USB drive.

**Updates:** the installed version checks GitHub Releases on start-up (and every 4 hours), downloads new versions in the background and asks you to restart. The portable version tells you when a new version is available and opens the download page. You can also use **Help → Check for Updates…**.

The app is not code-signed yet, so Windows SmartScreen may say "Windows protected your PC". Click **More info → Run anyway**.

New releases are built automatically by GitHub Actions on Windows whenever a version tag is pushed:

```bash
npm version patch      # e.g. 0.3.0 -> 0.3.1, creates a git tag
git push --follow-tags
```

## Run from source (development)

Requires [Node.js](https://nodejs.org) 20 or newer.

```bash
git clone https://github.com/norfahmimohdyusof/pdf-app.git
cd pdf-app
npm install
npm start
```

`npm install` prints some deprecation and audit warnings. They come from the build tool (electron-builder) and are not part of the app itself. Do not run `npm audit fix --force`, as it can install breaking versions.

To build the .exe files yourself on Windows: `npm run dist` (output in `dist/`).

## About digital signatures

A self-signed digital ID created in the app proves the file was not changed after signing, but other readers will see the signer as "unknown" until they trust that certificate. For signatures recognised by others, use a digital ID issued by a certificate authority (in Malaysia, a licensed CA under the Digital Signature Act 1997).

## Tests

```bash
npm test
```

## Code layout

```
src/
  main.js            Electron main process: window, menu, file dialogs, IPC
  signing.js         Digital signatures and self-signed digital ID creation (Node)
  preload.js         Safe bridge to the UI
  renderer/
    index.html       UI layout
    styles.css       Styles
    app.js           UI logic: viewer, annotations, stamps, organize, merge, password, search, forms
    pdf-ops.mjs      Pure PDF operations (rotate, merge, extract, flatten, forms, encryption)
test/
  pdf-ops.test.mjs   Unit tests for PDF operations
```

## License

MIT. pdf.js (Apache-2.0), pdf-lib (MIT), @signpdf (MIT) and node-forge (BSD/GPL dual) are free for commercial use.
