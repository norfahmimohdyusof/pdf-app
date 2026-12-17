# Helaian PDF

Aplikasi PDF desktop untuk Windows (juga boleh dijalankan di macOS/Linux), dibina dengan Electron, [pdf.js](https://github.com/mozilla/pdf.js) dan [pdf-lib](https://github.com/Hopding/pdf-lib).

## Fungsi

| Kategori | Fungsi |
| --- | --- |
| Lihat | Buka PDF (dialog, seret & lepas, atau klik dua kali fail `.pdf` selepas dipasang), gambar kecil halaman, zum (Ctrl + roda tetikus), muat lebar, lompat ke halaman |
| Cari | Cari teks dalam dokumen, Enter untuk padanan seterusnya, Shift+Enter untuk sebelumnya |
| Anotasi | Serlah kawasan, tambah teks (klik dua kali untuk sunting), lukis bebas, ubah warna, alih dan padam anotasi |
| Tandatangan | Lukis, taip atau muat naik imej tandatangan; letak, alih dan ubah saiz pada halaman. Tandatangan diingati untuk kegunaan seterusnya |
| Borang | Isi medan borang PDF (teks, kotak semak, senarai pilihan, butang radio) di tab **Borang** |
| Halaman | Putar, padam, susun semula (seret gambar kecil), sisip/gabung PDF lain, ekstrak atau pisah halaman ke fail baharu |
| Fail | Gabung beberapa PDF sekali gus, Simpan / Simpan Sebagai, Buat Asal (Ctrl+Z) |

Anotasi kekal boleh disunting semasa aplikasi dibuka, dan dilukis terus ke dalam halaman (diratakan) apabila disimpan.

## Pintasan papan kekunci

| Kekunci | Tindakan |
| --- | --- |
| Ctrl+O / Ctrl+S / Ctrl+Shift+S | Buka / Simpan / Simpan Sebagai |
| Ctrl+Z | Buat asal |
| Ctrl+F | Cari |
| Ctrl+R / Ctrl+Shift+R | Putar halaman kanan / kiri |
| Ctrl+E | Ekstrak halaman |
| V, H, T, D, S | Alat Pilih, Serlah, Teks, Lukis, Tandatangan |
| Delete | Padam anotasi yang dipilih |

## Cara jalankan (pembangunan)

Perlu [Node.js](https://nodejs.org) versi 20 atau lebih baharu.

```bash
git clone https://github.com/norfahmimohdyusof/pdf-app.git
cd pdf-app
npm install
npm start
```

## Bina installer Windows (.exe)

Jalankan di komputer Windows:

```bash
npm run dist
```

Installer akan berada dalam folder `dist/` (contoh: `Helaian PDF Setup 0.1.0.exe`).

## Ujian

```bash
npm test
```

## Struktur kod

```
src/
  main.js            Proses utama Electron: tetingkap, menu, dialog fail
  preload.js         Jambatan selamat ke antara muka
  renderer/
    index.html       Susun atur antara muka
    styles.css       Gaya
    app.js           Logik antara muka: paparan, anotasi, tandatangan, carian, borang
    pdf-ops.mjs      Operasi PDF tulen (putar, gabung, ekstrak, ratakan anotasi, borang)
test/
  pdf-ops.test.mjs   Ujian unit operasi PDF
```

## Lesen

MIT. pdf.js (Apache-2.0) dan pdf-lib (MIT) adalah percuma untuk kegunaan komersial.
