import { z } from 'zod';
import { gstinProblem } from './billing/gst';

/**
 * The Codevibe seal service as the browser and the server both see it: the scopes an API key
 * can carry, the states of an account's business verification, and the rules of its form.
 */

/** What an API key may be used for. A key made before scopes existed has `envelopes`. */
export const API_KEY_SCOPES = ['envelopes', 'seal'] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
export const DEFAULT_API_KEY_SCOPES: readonly ApiKeyScope[] = ['envelopes'];

export const isApiKeyScope = (value: unknown): value is ApiKeyScope =>
  typeof value === 'string' && (API_KEY_SCOPES as readonly string[]).includes(value);

export const SCOPE_LABELS: Record<ApiKeyScope, { name: string; hint: string }> = {
  envelopes: {
    name: 'Envelopes and templates',
    hint: 'Send documents for signature and read them back.',
  },
  seal: {
    name: 'Codevibe seal',
    hint: 'Seal documents on your own server with the Codevibe seal. Needs an approved business verification.',
  },
};

export const SEAL_VERIFICATION_STATUSES = ['pending', 'approved', 'rejected', 'suspended'] as const;
export type SealVerificationStatus = (typeof SEAL_VERIFICATION_STATUSES)[number];

export const TAX_ID_KINDS = ['gstin', 'pan'] as const;
export type TaxIdKind = (typeof TAX_ID_KINDS)[number];

/** A PAN: five letters, four digits, one letter; the fourth letter is the kind of holder. */
const PAN = /^[A-Z]{3}[ABCFGHJLPT][A-Z][0-9]{4}[A-Z]$/;

/** What is wrong with a tax id, in words for the form; null when it is fine. */
export function taxIdProblem(kind: TaxIdKind, value: string): string | null {
  if (kind === 'pan') {
    return PAN.test(value)
      ? null
      : 'A PAN has 10 characters, for example AANCC6406C. Check it and try again.';
  }
  const problem = gstinProblem(value);
  if (problem === 'format') return 'A GSTIN has 15 characters, for example 06AANCC6406C1ZX.';
  if (problem) return 'This GSTIN does not pass its own check. One character is probably mistyped.';
  return null;
}

const line = (max: number) =>
  z
    .string()
    .transform((value) => value.replace(/\s+/g, ' ').trim())
    .pipe(z.string().max(max, `Keep this under ${max} characters`));

/** No control characters: these names are printed on the public verify page. */
const printable = (value: string) => !/\p{Cc}/u.test(value);

export const sealVerificationShape = {
  organisationName: line(160).pipe(
    z
      .string()
      .min(2, 'Enter the registered name of the organisation')
      .refine(printable, 'Remove the characters that cannot be printed'),
  ),
  taxIdKind: z.enum(TAX_ID_KINDS, { error: 'Choose GSTIN or PAN' }),
  taxId: z
    .string()
    .transform((value) => value.replace(/\s+/g, '').toUpperCase())
    .pipe(z.string().min(1, 'Enter the GSTIN or the PAN of the organisation').max(15)),
  contactName: line(120).pipe(
    z.string().min(2, 'Enter the name of the person we can ask about this request'),
  ),
  contactEmail: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.email('Enter an email address we can reach that person at').max(254)),
  contactPhone: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value ? value.replace(/[\s()-]/g, '') : null))
    .refine(
      (value) => value === null || /^\+?[0-9]{8,15}$/.test(value),
      'Enter a phone number with 8 to 15 digits, or leave it empty',
    ),
};

export const sealVerificationSchema = z
  .object(sealVerificationShape)
  .superRefine((details, ctx) => {
    const problem = taxIdProblem(details.taxIdKind, details.taxId);
    if (problem) ctx.addIssue({ code: 'custom', path: ['taxId'], message: problem });
  });

export type SealVerificationInput = z.input<typeof sealVerificationSchema>;
export type SealVerificationDetails = z.output<typeof sealVerificationSchema>;

/** All but the last four characters of a tax id replaced, for a page others may see. */
export const maskTaxId = (value: string) =>
  value.length <= 4 ? value : `${'•'.repeat(value.length - 4)}${value.slice(-4)}`;

/** "Acme Ltd", or "Acme Ltd, through Hrvibe" when a verified platform sealed for its customer. */
export function sealedForName(seal: { sealedFor: string; sealedThrough?: string | null }): string {
  return seal.sealedThrough ? `${seal.sealedFor}, through ${seal.sealedThrough}` : seal.sealedFor;
}

/**
 * "Sealed by Codevibe for Acme Ltd on 5 Dec 2026": the line of the public verify page, with
 * the date from the seal log. A seal a platform asked for names both, "for Acme Ltd, through
 * Hrvibe, on 5 Dec 2026", so the line always ends at an account Codevibe verified.
 */
export function sealedByLine(
  seal: { sealedFor: string; sealedThrough?: string | null; sealedAt: string },
  timeZone = 'UTC',
): string {
  const { sealedAt } = seal;
  const date = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone,
  }).format(new Date(sealedAt));
  return `Sealed by Codevibe for ${sealedForName(seal)}${seal.sealedThrough ? ',' : ''} on ${date}`;
}

export const SEAL_STATUS_TEXT: Record<SealVerificationStatus, { label: string; text: string }> = {
  pending: {
    label: 'Waiting for review',
    text: 'We are checking the details. We write to the contact person if we need anything.',
  },
  approved: {
    label: 'Approved',
    text: 'This account can use the Codevibe seal with an API key that has the seal scope.',
  },
  rejected: {
    label: 'Not approved',
    text: 'The request was not approved. Correct the details and send it again.',
  },
  suspended: {
    label: 'Suspended',
    text: 'Sealing is switched off for this account. Write to us to have it looked at.',
  },
};
