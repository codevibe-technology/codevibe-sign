import { SignError, type Document, type Envelope } from '@codevibe_technology/sign-core';
import { describe, expect, it } from 'vitest';
import { defaultPdfEngine } from './engine';
import { makePdf } from './testing/real-pdf';

const envelope = {} as Envelope;
const document = {} as Document;
// An empty name is refused by the PDF package, which shows the brand reached it.
const brand = { name: '' };

const refused = async (work: () => Promise<unknown> | undefined) => {
  const error = await Promise.resolve()
    .then(work)
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(SignError);
  expect((error as SignError).code).toBe('VALIDATION');
  expect((error as SignError).details).toMatchObject({ field: 'brand.name' });
};

describe('defaultPdfEngine', () => {
  it('hands the brand to every certificate and audit trail it draws', async () => {
    const input = { envelope, document, events: [], brand };
    await refused(async () => defaultPdfEngine.appendCertificate(await makePdf(1), input));
    await refused(() => defaultPdfEngine.certificatePdf?.(input));
    await refused(() => defaultPdfEngine.certificateWithAuditTrailPdf?.(input));
    await refused(() => defaultPdfEngine.auditTrailPdf?.({ envelope, events: [], brand }));
  });
});
