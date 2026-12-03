import { createHash } from 'node:crypto';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { SignError } from '@codevibe_technology/sign-core';
import { auditTrailPdf } from './audit-trail';
import type { CertificateBrand } from './brand';
import { appendCertificate, certificatePdf, certificateWithAuditTrailPdf } from './certificate';
import {
  A4,
  document,
  envelope,
  event,
  makePdf,
  makePng,
  pageContent,
  shownText,
} from './testing/fixtures';

const PAGE = { width: A4[0], height: A4[1] };
const GENERATED_AT = '2026-11-19T11:00:00.000Z';
const RECORD_URL = 'https://sign.example.com/r/abc';
const events = [
  event(1, 'envelope.sent'),
  event(2, 'recipient.signed', { recipientId: 'r1' }),
  event(3, 'envelope.completed'),
];
const base = {
  envelope: envelope(),
  document: document(),
  events,
  generatedAt: GENERATED_AT,
  recordUrl: RECORD_URL,
};

const sha = (text: string) => createHash('sha256').update(text, 'latin1').digest('hex');

/** The navy of "codevibe" in the default lockup: never drawn when a brand is given. */
const LOCKUP_NAVY = /0\.05098\d* 0\.10588\d* 0\.16470?\d* rg/;
/** #FF5A1F, the test brand's colour. */
const BRAND_FILL = /1 0\.35294\d* 0\.121568\d* rg/;

const vector = (width = 100, height = 20): CertificateBrand => ({
  name: 'Hrvibe',
  logo: {
    type: 'vector',
    width,
    height,
    paths: [{ d: `M0 0H${width}V${height}H0Z`, fill: '#FF5A1F' }],
  },
});

/** Where each vector path was placed, and its scale, from the content stream. */
function placements(content: string) {
  return [
    ...content.matchAll(
      /1 0 0 1 ([\d.-]+) ([\d.-]+) cm\s+1 0 0 1 0 0 cm\s+([\d.]+) 0 0 -[\d.]+ 0 0 cm/g,
    ),
  ].map((m) => ({ x: Number(m[1]), y: Number(m[2]), scale: Number(m[3]) }));
}

async function imageCount(bytes: Uint8Array): Promise<number> {
  const doc = await PDFDocument.load(bytes);
  return doc.context
    .enumerateIndirectObjects()
    .filter(
      ([, object]) =>
        object instanceof PDFRawStream &&
        object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'),
    ).length;
}

describe('the default brand', () => {
  // Hashes of the page content as drawn before the brand option existed (main at 3e92030).
  it('draws the same certificate page as before without a brand', async () => {
    const output = await appendCertificate(await makePdf([{ size: A4 }]), base);
    expect(sha(await pageContent(output, 1))).toBe(
      'f7459b41ad2a5f591000557d699e21185b70220d82a3ff211db8d9fb87a19f25',
    );
  });

  it('draws the same audit trail page as before without a brand', async () => {
    const output = await auditTrailPdf({
      envelope: envelope(),
      events,
      generatedAt: GENERATED_AT,
    });
    expect(sha(await pageContent(output, 0))).toBe(
      'a1828940fd2d200679e921af2804fafc9db3bba7f6686639032b69422ed47e72',
    );
  });

  it('draws the same certificate and audit trail as before without a brand', async () => {
    const output = await certificateWithAuditTrailPdf(base);
    expect(sha(await pageContent(output, 0))).toBe(
      '75599826d3e267ed8f2cb732527bed44521c270f8b16128b49f83dd354d8ecc0',
    );
    expect(sha(await pageContent(output, 1))).toBe(
      'b2edcf730e3a75f44fde66ff255be976c27a0d83ae4d79d5ba383aee24e30efd',
    );
  });
});

describe('a brand on the certificate', () => {
  it('draws a vector logo in place of the lockup, centred under the code', async () => {
    const output = await appendCertificate(await makePdf([{ size: A4 }]), {
      ...base,
      brand: vector(),
    });
    const content = await pageContent(output, 1);
    expect(shownText(content)).toContain('Signing certificate provided by:');
    expect(content).toMatch(BRAND_FILL);
    expect(content).not.toMatch(LOCKUP_NAVY);
    const placed = placements(content);
    expect(placed).toHaveLength(1);
    const { x, y, scale } = placed[0]!;
    // 12 points tall, so 60 wide, centred in the 104-point column at the right margin.
    expect(scale * 20).toBeCloseTo(12);
    const right = PAGE.width - 44;
    expect(x).toBeCloseTo(right - 104 + (104 - 60) / 2);
    expect(y).toBeLessThan(PAGE.height - 44 - 104);
    expect(y).toBeGreaterThan(PAGE.height - 44 - 200);
  });

  it('shrinks a logo wider than the column to fit it', async () => {
    const output = await appendCertificate(await makePdf([{ size: A4 }]), {
      ...base,
      brand: vector(1000, 20),
    });
    const [placed] = placements(await pageContent(output, 1));
    expect(placed!.scale * 1000).toBeCloseTo(104);
    expect(placed!.x).toBeCloseTo(PAGE.width - 44 - 104);
  });

  it('draws a PNG logo, embedded once for several certificates', async () => {
    const brand: CertificateBrand = {
      name: 'Hrvibe',
      logo: { type: 'png', bytes: makePng(50, 10) },
    };
    const output = await certificatePdf([
      { ...base, brand },
      { ...base, brand },
    ]);
    expect(await imageCount(output)).toBe(1);
    for (const index of [0, 1]) {
      const content = await pageContent(output, index);
      expect(content).toMatch(/\/[\w-]+ Do/);
      expect(content).not.toMatch(LOCKUP_NAVY);
      // 12 points tall, so 60 wide.
      expect(content).toMatch(/60 0 0 12 [\d.]+ [\d.]+ cm/);
    }
  });

  it('prints the name when the brand has no logo', async () => {
    const output = await appendCertificate(await makePdf([{ size: A4 }]), {
      ...base,
      brand: { name: 'Hrvibe' },
    });
    const content = await pageContent(output, 1);
    expect(shownText(content)).toContain('Hrvibe');
    expect(content).not.toMatch(LOCKUP_NAVY);
  });

  it('fits a long name into the column', async () => {
    const name = 'Hrvibe Human Resources Private Limited';
    const output = await appendCertificate(await makePdf([{ size: A4 }]), {
      ...base,
      brand: { name },
    });
    const content = await pageContent(output, 1);
    expect(shownText(content)).toContain(name);
  });
});

describe('a brand on the audit trail', () => {
  it('puts the brand after "Provided by" at the top right', async () => {
    const output = await auditTrailPdf({
      envelope: envelope(),
      events,
      generatedAt: GENERATED_AT,
      brand: vector(),
    });
    const content = await pageContent(output, 0);
    expect(shownText(content)).toContain('Provided by');
    expect(content).toMatch(BRAND_FILL);
    expect(content).not.toMatch(LOCKUP_NAVY);
    const [placed] = placements(content);
    // 11 points tall, so 55 wide, flush with the right margin.
    expect(placed!.scale * 20).toBeCloseTo(11);
    expect(placed!.x).toBeCloseTo(PAGE.width - 44 - 55);
  });

  it('carries the brand onto the audit trail pages of the combined file', async () => {
    const output = await certificateWithAuditTrailPdf({ ...base, brand: vector() });
    for (const index of [0, 1]) {
      const content = await pageContent(output, index);
      expect(content).toMatch(BRAND_FILL);
      expect(content).not.toMatch(LOCKUP_NAVY);
    }
  });
});

describe('checking a brand', () => {
  const refused = async (brand: unknown) => {
    const error = await appendCertificate(await makePdf([{ size: A4 }]), {
      ...base,
      brand: brand as CertificateBrand,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignError);
    expect((error as SignError).code).toBe('VALIDATION');
  };
  const path = { d: 'M0 0H1V1Z', fill: '#000000' };
  const logo = (overrides: Record<string, unknown>) => ({
    name: 'Hrvibe',
    logo: { type: 'vector', width: 10, height: 10, paths: [path], ...overrides },
  });

  it('refuses an empty or very long name', async () => {
    await refused({ name: '  ' });
    await refused({ name: 'x'.repeat(101) });
  });

  it('refuses a colour that is not #rrggbb', async () => {
    await refused(logo({ paths: [{ d: 'M0 0H1V1Z', fill: 'red' }] }));
    await refused(logo({ paths: [{ d: 'M0 0H1V1Z', stroke: '#12345' }] }));
  });

  it('refuses a vector logo without a size or paths', async () => {
    await refused(logo({ width: 0 }));
    await refused(logo({ height: Number.NaN }));
    await refused(logo({ paths: [] }));
    await refused(logo({ paths: Array.from({ length: 501 }, () => path) }));
    await refused(logo({ paths: [{ d: '' }] }));
    await refused(logo({ paths: [{ d: 'M0 0H1', stroke: '#000000', strokeWidth: -1 }] }));
  });

  it('refuses a PNG logo that is not a PNG, and an unknown logo type', async () => {
    await refused({ name: 'Hrvibe', logo: { type: 'png', bytes: new Uint8Array([1, 2, 3]) } });
    await refused({ name: 'Hrvibe', logo: { type: 'svg', bytes: new Uint8Array() } });
  });
});
