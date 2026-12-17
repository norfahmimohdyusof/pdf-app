// Certificate-based digital signatures (PKCS#7) and self-signed digital ID generation.
// Runs in the main process (Node.js).
const forge = require('node-forge');
const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');
const { SignPdf } = require('@signpdf/signpdf');
const { P12Signer } = require('@signpdf/signer-p12');
const { pdflibAddPlaceholder } = require('@signpdf/placeholder-pdf-lib');

/** Read the owner details of a .p12/.pfx digital ID (also verifies the password). */
function readCertificateInfo(p12Bytes, password) {
  let p12;
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(Buffer.from(p12Bytes).toString('binary')));
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, password || '');
  } catch (err) {
    throw new Error('Could not open the digital ID. Check the password and the .p12/.pfx file.');
  }
  const bags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
  const keyBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || [];
  if (!bags.length || !keyBags.length) throw new Error('The digital ID file does not contain a certificate and private key.');
  const cert = bags[0].cert;
  const attr = (name) => {
    const a = cert.subject.getField(name);
    return a ? a.value : '';
  };
  return {
    commonName: attr('CN') || 'Unnamed',
    organization: attr('O'),
    email: attr('E') || (cert.subject.attributes.find((x) => x.name === 'emailAddress') || {}).value || '',
    issuer: (cert.issuer.getField('CN') || {}).value || '',
    validFrom: cert.validity.notBefore.toISOString(),
    validTo: cert.validity.notAfter.toISOString(),
    selfSigned: cert.isIssuer(cert),
  };
}

function two(n) {
  return String(n).padStart(2, '0');
}
function formatDate(d) {
  return `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/**
 * Digitally sign a PDF.
 * @param {Uint8Array} pdfBytes PDF without a password
 * @param {object} o { p12, password, reason, location, contactInfo, visible: { pageIndex, x, y } | null }
 */
async function signPdf(pdfBytes, o) {
  const info = readCertificateInfo(o.p12, o.password);
  const doc = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  if (doc.isEncrypted) throw new Error('Remove the document password before signing digitally.');
  const signingTime = new Date();
  let widgetRect = [0, 0, 0, 0];
  let pdfPage;
  if (o.visible) {
    // Visible signature box (drawn onto the page).
    pdfPage = doc.getPage(o.visible.pageIndex);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const w = 210;
    const h = 58;
    const { x, y } = o.visible;
    pdfPage.drawRectangle({ x, y, width: w, height: h, borderColor: rgb(0.06, 0.46, 0.43), borderWidth: 1, color: rgb(0.94, 0.99, 0.98) });
    const safe = (t) => String(t || '').replace(/[^\x20-\x7E]/g, '?');
    pdfPage.drawText('Digitally signed by', { x: x + 6, y: y + h - 13, size: 7, font, color: rgb(0.3, 0.35, 0.4) });
    pdfPage.drawText(safe(info.commonName).slice(0, 38), { x: x + 6, y: y + h - 27, size: 11, font: bold, color: rgb(0.06, 0.3, 0.3) });
    pdfPage.drawText(`Date: ${formatDate(signingTime)}`, { x: x + 6, y: y + h - 40, size: 7, font, color: rgb(0.2, 0.2, 0.2) });
    if (o.reason) pdfPage.drawText(`Reason: ${safe(o.reason)}`.slice(0, 55), { x: x + 6, y: y + h - 51, size: 7, font, color: rgb(0.2, 0.2, 0.2) });
    widgetRect = [x, y, x + w, y + h];
  }
  pdflibAddPlaceholder({
    pdfDoc: doc,
    pdfPage,
    reason: o.reason || 'I approve this document',
    contactInfo: o.contactInfo || info.email || '',
    name: info.commonName,
    location: o.location || '',
    signingTime,
    widgetRect,
    appName: 'Helaian PDF',
  });
  const withPlaceholder = await doc.save({ useObjectStreams: false });
  const signer = new P12Signer(Buffer.from(o.p12), { passphrase: o.password || '' });
  const signed = await new SignPdf().sign(Buffer.from(withPlaceholder), signer, signingTime);
  return { bytes: new Uint8Array(signed), info };
}

/** Create a self-signed digital ID (.p12). Suitable for internal use and testing. */
function createSelfSignedP12({ commonName, organization, email, password, years = 3 }) {
  if (!commonName) throw new Error('Name is required.');
  if (!password || password.length < 4) throw new Error('The digital ID password must be at least 4 characters.');
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = `01${forge.util.bytesToHex(forge.random.getBytesSync(8))}`;
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date();
  cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + years);
  const attrs = [{ name: 'commonName', value: commonName }];
  if (organization) attrs.push({ name: 'organizationName', value: organization });
  if (email) attrs.push({ name: 'emailAddress', value: email });
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, nonRepudiation: true },
    { name: 'extKeyUsage', emailProtection: true },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm: '3des', friendlyName: commonName });
  return new Uint8Array(Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), 'binary'));
}

module.exports = { readCertificateInfo, signPdf, createSelfSignedP12 };
