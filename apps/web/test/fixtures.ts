import { inflateSync } from 'node:zlib';
import forge from 'node-forge';
import { PDFDocument, StandardFonts } from 'pdf-lib';

/** An A4 PDF with `pages` pages of text. */
export async function makePdf(pages = 1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) {
    doc.addPage([595.28, 841.89]).drawText(`Offer letter, page ${i + 1}`, { x: 72, y: 760, font });
  }
  return doc.save();
}

/** A throwaway self-signed seal certificate as PKCS#12. */
export function makeP12(passphrase: string): Uint8Array {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  const subject = [
    { name: 'commonName', value: 'Acme seal' },
    { name: 'organizationName', value: 'Acme' },
  ];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], passphrase, {
    algorithm: '3des',
  });
  return new Uint8Array(Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary'));
}

/** A real 1x1 PNG, as base64. */
export const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/**
 * The text pdf-lib drew with the standard fonts: the hex strings of every Flate stream, decoded.
 *
 * Each stream is read by its declared /Length. Reading up to the next `\r?\nendstream` instead
 * loses a stream whose compressed bytes happen to end in `\r`: that byte is then taken for part
 * of the line break, the cut-off data no longer inflates, and the page comes back as no text.
 */
export function pdfText(bytes: Uint8Array): string {
  const raw = Buffer.from(bytes).toString('latin1');
  const streamStart = /(?<!end)stream\r?\n/g;
  let text = '';
  for (let match = streamStart.exec(raw); match; match = streamStart.exec(raw)) {
    const dictionary = raw.slice(raw.lastIndexOf('obj', match.index), match.index);
    const declared = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dictionary);
    if (!declared) throw new Error(`a stream at byte ${match.index} has no direct /Length`);
    const start = match.index + match[0].length;
    const end = start + Number(declared[1]);
    streamStart.lastIndex = end;
    if (!/\/FlateDecode/.test(dictionary)) continue;
    const content = inflateSync(bytes.subarray(start, end)).toString('latin1');
    for (const hex of content.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) {
      text += `${Buffer.from(hex[1]!, 'hex').toString('latin1')}\n`;
    }
  }
  return text;
}
