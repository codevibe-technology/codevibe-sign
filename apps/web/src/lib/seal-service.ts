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

/**
 * Scripts that write real words with a zero-width joiner or non-joiner: the scripts of India
 * and its neighbours, where they choose the form of a conjunct, and Arabic script, where
 * Urdu, Persian and others use the non-joiner between letters.
 */
const JOINER_SCRIPTS = [
  /\p{Script=Devanagari}/u,
  /\p{Script=Bengali}/u,
  /\p{Script=Gurmukhi}/u,
  /\p{Script=Gujarati}/u,
  /\p{Script=Oriya}/u,
  /\p{Script=Tamil}/u,
  /\p{Script=Telugu}/u,
  /\p{Script=Kannada}/u,
  /\p{Script=Malayalam}/u,
  /\p{Script=Sinhala}/u,
  /\p{Script=Arabic}/u,
];
const LETTER_OR_MARK = /^[\p{L}\p{M}]$/u;
const JOINERS = /[\u200C\u200D]/u;
const UNPRINTABLE = /[\p{Cc}\p{Cf}\u115F\u1160\u2800\u3164\uFFA0]|\u034F|\u17B4|\u17B5/u;

/**
 * A zero-width joiner or non-joiner is part of the word only with a letter or mark on each
 * side, both of the same one of those scripts. Anywhere else (at an edge, beside a space, a
 * digit, Latin or another joiner, or between two scripts) it only hides something.
 */
function joinerInPlace(before: string | undefined, after: string | undefined): boolean {
  if (!before || !after || !LETTER_OR_MARK.test(before) || !LETTER_OR_MARK.test(after)) {
    return false;
  }
  return JOINER_SCRIPTS.some((script) => script.test(before) && script.test(after));
}

/**
 * Whether a name can be printed as it is on the public verify page: no control characters,
 * no invisible format characters (direction overrides, zero-width marks), and none of the
 * characters that are letters or symbols by category but draw nothing, so a name could hide
 * text or look like another: the Hangul fillers, the Khmer inherent vowels, the combining
 * grapheme joiner and the blank Braille pattern. The one exception is a zero-width joiner
 * or non-joiner inside a word of a script that writes with them, as many Indian names do.
 */
export function printableName(value: string): boolean {
  const characters = Array.from(value);
  return characters.every((character, index) =>
    JOINERS.test(character)
      ? joinerInPlace(characters[index - 1], characters[index + 1])
      : !UNPRINTABLE.test(character),
  );
}

export const sealVerificationShape = {
  organisationName: line(160).pipe(
    z
      .string()
      .min(2, 'Enter the registered name of the organisation')
      .refine(printableName, 'Remove the characters that cannot be printed'),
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

/**
 * The line of the public verify page for a seal made through the service, with the date of
 * the seal log: "Sealed by Codevibe for Acme Ltd on 5 Dec 2026". The name is always the
 * account Codevibe verified, never text a caller sent: a customer a platform named for the
 * seal stays in the seal log and is not shown.
 */
export function sealedByLine(
  seal: { sealedFor: string; sealedAt: string },
  timeZone = 'UTC',
): string {
  const date = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone,
  }).format(new Date(seal.sealedAt));
  return `Sealed by Codevibe for ${seal.sealedFor} on ${date}`;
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
