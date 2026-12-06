import { describe, expect, it } from 'vitest';
import {
  DEFAULT_API_KEY_SCOPES,
  isApiKeyScope,
  maskTaxId,
  sealedByLine,
  sealVerificationSchema,
  taxIdProblem,
} from './seal-service';

const DETAILS = {
  organisationName: '  Acme   Traders Private Limited ',
  taxIdKind: 'gstin',
  taxId: '06aancc6406c1zx',
  contactName: 'Asha Rao',
  contactEmail: ' Asha@Acme.example ',
  contactPhone: '+91 98765 43210',
};

describe('API key scopes', () => {
  it('knows its scopes and gives an old key envelopes only', () => {
    expect(isApiKeyScope('seal')).toBe(true);
    expect(isApiKeyScope('envelopes')).toBe(true);
    expect(isApiKeyScope('admin')).toBe(false);
    expect(isApiKeyScope(undefined)).toBe(false);
    expect(DEFAULT_API_KEY_SCOPES).toEqual(['envelopes']);
  });
});

describe('the business verification form', () => {
  it('cleans what it accepts', () => {
    expect(sealVerificationSchema.parse(DETAILS)).toEqual({
      organisationName: 'Acme Traders Private Limited',
      taxIdKind: 'gstin',
      taxId: '06AANCC6406C1ZX',
      contactName: 'Asha Rao',
      contactEmail: 'asha@acme.example',
      contactPhone: '+919876543210',
    });
    expect(sealVerificationSchema.parse({ ...DETAILS, contactPhone: '' }).contactPhone).toBeNull();
  });

  it('takes a PAN in place of a GSTIN', () => {
    const parsed = sealVerificationSchema.parse({
      ...DETAILS,
      taxIdKind: 'pan',
      taxId: 'aancc 6406c',
    });
    expect(parsed.taxId).toBe('AANCC6406C');
  });

  const field = (input: Record<string, unknown>) => {
    const result = sealVerificationSchema.safeParse(input);
    return result.success ? null : result.error.issues[0]?.path.join('.');
  };

  it('refuses what it cannot check, naming the field', () => {
    expect(field({ ...DETAILS, taxId: '06AANCC6406C1ZY' })).toBe('taxId');
    expect(field({ ...DETAILS, taxIdKind: 'pan' })).toBe('taxId');
    expect(field({ ...DETAILS, taxIdKind: 'vat' })).toBe('taxIdKind');
    expect(field({ ...DETAILS, organisationName: ' ' })).toBe('organisationName');
    expect(field({ ...DETAILS, organisationName: 'x'.repeat(161) })).toBe('organisationName');
    expect(field({ ...DETAILS, organisationName: 'Acme\u0007Ltd' })).toBe('organisationName');
    // Letters and symbols that draw nothing are refused like format characters.
    for (const blank of ['\u3164', '\u115F', '\u1160', '\uFFA0', '\u2800', '\u034F']) {
      expect(field({ ...DETAILS, organisationName: `Acme${blank}Limited` })).toBe(
        'organisationName',
      );
    }
    // Names in other scripts are plain text.
    expect(field({ ...DETAILS, organisationName: 'आचार्य ट्रेडर्स प्राइवेट लिमिटेड' })).toBeNull();
    expect(field({ ...DETAILS, organisationName: '한국 주식회사' })).toBeNull();
    // Invisible format characters can make a printed name read as another one.
    expect(field({ ...DETAILS, organisationName: 'Acme\u202Edtl knaB' })).toBe('organisationName');
    expect(field({ ...DETAILS, organisationName: 'Acme\u200B Limited' })).toBe('organisationName');
    expect(field({ ...DETAILS, organisationName: '\u2066Acme Limited\u2069' })).toBe(
      'organisationName',
    );
    expect(field({ ...DETAILS, contactEmail: 'not an address' })).toBe('contactEmail');
    expect(field({ ...DETAILS, contactPhone: 'call me' })).toBe('contactPhone');
    expect(field({ ...DETAILS, contactName: '' })).toBe('contactName');
  });

  it('says what is wrong with a tax id in words', () => {
    expect(taxIdProblem('pan', 'AANCC6406C')).toBeNull();
    expect(taxIdProblem('pan', 'AANCC6406')).toContain('10 characters');
    expect(taxIdProblem('gstin', '06AANCC6406C1ZX')).toBeNull();
    expect(taxIdProblem('gstin', '06AANCC')).toContain('15 characters');
    expect(taxIdProblem('gstin', '06AANCC6406C1ZY')).toContain('mistyped');
  });
});

describe('what the pages print', () => {
  it('masks all but the end of a tax id', () => {
    expect(maskTaxId('AANCC6406C')).toBe('••••••406C');
    expect(maskTaxId('406C')).toBe('406C');
  });

  it('writes the line of the verify page', () => {
    expect(sealedByLine({ sealedFor: 'Acme Traders', sealedAt: '2026-12-05T10:00:00.000Z' })).toBe(
      'Sealed by Codevibe for Acme Traders on 5 Dec 2026',
    );
    // The date is the day in the given zone, not the reader's.
    expect(
      sealedByLine({ sealedFor: 'Acme', sealedAt: '2026-12-05T20:00:00.000Z' }, 'Asia/Kolkata'),
    ).toBe('Sealed by Codevibe for Acme on 6 Dec 2026');
    // Nothing but the verified name and the date is ever in the line.
    expect(
      sealedByLine({
        sealedFor: 'Hrvibe',
        sealedAt: '2026-12-05T10:00:00.000Z',
        namedCustomer: 'Utkarsh Traders',
      } as Parameters<typeof sealedByLine>[0]),
    ).toBe('Sealed by Codevibe for Hrvibe on 5 Dec 2026');
  });
});
