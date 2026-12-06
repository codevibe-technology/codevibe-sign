import 'server-only';
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { p12Signer, sealCertificate } from '@codevibe_technology/sign-pdf';
import type { SealServiceCertificates } from '@codevibe_technology/sign-server';
import { env, type Env } from '../env';
import type { SealKeyHolder } from './service';

type Previous = SealServiceCertificates['previous'];
type KeyEnv = Pick<
  Env,
  'SEAL_P12_PATH' | 'SEAL_PASSPHRASE' | 'SEAL_ALLOW_WEAK_KEY' | 'SEAL_PREVIOUS_CERTIFICATES_PATH'
>;

const pemOf = (der: Uint8Array) => new X509Certificate(der).toString().trim();

/**
 * The certificates the service sealed with before, from the operator's file. Each entry is a
 * PEM certificate and the time it was last used; anything else in the file is an error the
 * operator has to fix, so it throws.
 */
export function readPreviousCertificates(path: string | undefined): Previous {
  if (!path) return [];
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed)) {
    throw new Error('SEAL_PREVIOUS_CERTIFICATES_PATH must hold a JSON list');
  }
  return parsed.map((entry: unknown, index) => {
    const { pem, until } = (entry ?? {}) as { pem?: unknown; until?: unknown };
    if (typeof pem !== 'string' || typeof until !== 'string' || Number.isNaN(Date.parse(until))) {
      throw new Error(
        `SEAL_PREVIOUS_CERTIFICATES_PATH: entry ${index + 1} needs "pem" and an ISO time in "until"`,
      );
    }
    const certificate = new X509Certificate(pem);
    return {
      pem: certificate.toString().trim(),
      sha256: createHash('sha256').update(certificate.raw).digest('hex'),
      until: new Date(until).toISOString(),
    };
  });
}

/**
 * Opens this install's seal key, the same file and passphrase the sign server seals with, and
 * returns something that can seal a document digest with it: it builds the signed attributes
 * of the seal and signs those, never bytes handed to it. The key stays inside the returned object:
 * nothing here returns, prints or logs it or its passphrase.
 */
export function openSealKey(config: KeyEnv): SealKeyHolder {
  if (!config.SEAL_P12_PATH) throw new Error('SEAL_P12_PATH is not set');
  const p12 = new Uint8Array(readFileSync(config.SEAL_P12_PATH));
  // Refuses an expired or weak key before anything is signed with it.
  const { sha256 } = sealCertificate({
    p12,
    passphrase: config.SEAL_PASSPHRASE,
    allowWeakKey: config.SEAL_ALLOW_WEAK_KEY,
  });
  const signer = p12Signer({ p12, passphrase: config.SEAL_PASSPHRASE });
  const previous = readPreviousCertificates(config.SEAL_PREVIOUS_CERTIFICATES_PATH);
  let chain: string[] | undefined;
  return {
    async certificate() {
      chain ??= (await signer.certificateChain()).map(pemOf);
      return { chain, sha256 };
    },
    previous: async () => previous,
    sealDocumentDigest: (documentDigest, signingTime) =>
      signer.sealDocumentDigest(documentDigest, { signingTime }),
  };
}

const holder = globalThis as unknown as { __cvsSealKey?: SealKeyHolder };

/** The install's seal key, opened once per process. Throws while it cannot be opened. */
export function sealKeyHolder(): SealKeyHolder {
  holder.__cvsSealKey ??= openSealKey(env());
  return holder.__cvsSealKey;
}
