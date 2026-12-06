import { createHash, randomBytes } from 'node:crypto';
import forge from 'node-forge';
import { SignError } from '@codevibe_technology/sign-core';
import { assertSealIdentity, certificateDer, readP12 } from './cms';

export interface ReissueSealOptions {
  /** The PKCS#12 file that holds the seal key today. It is read, never changed. */
  p12: Uint8Array;
  passphrase: string;
  /** Days the new certificate stays valid, from `now`. Default 1095 (three years). */
  days?: number;
  /** Default: the current time. */
  now?: Date;
}

export interface ReissuedSeal {
  /** A new PKCS#12 file: the same key, the new certificate, the same passphrase. */
  p12: Uint8Array;
  /** The new certificate, PEM. */
  certificatePem: string;
  /** SHA-256 of the new certificate (DER), lowercase hex. */
  sha256: string;
  notBefore: Date;
  notAfter: Date;
  /** The certificate the key had until now, to keep trusted for files already sealed. */
  previous: { pem: string; sha256: string };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
/** id-kp-documentSigning, RFC 9336. */
const DOCUMENT_SIGNING = '1.3.6.1.5.5.7.3.36';

const fingerprint = (certificate: forge.pki.Certificate) =>
  createHash('sha256')
    .update(Buffer.from(certificateDer(certificate), 'binary'))
    .digest('hex');

/**
 * Issues a new self-signed certificate for the key in a PKCS#12 file, with the profile of a
 * seal and nothing wider: `CA:FALSE`, key usage `digitalSignature` and `nonRepudiation` only,
 * extended key usage `documentSigning` only. The subject stays the same. The key is not
 * changed and never leaves the returned file, which is protected by the same passphrase.
 *
 * For a seal whose first certificate was made too wide (a CA certificate, or one that also
 * allows email protection). Files sealed before carry the old certificate: keep trusting it
 * (`previous`) beside the new one.
 *
 * Refuses a key whose certificate was issued by a separate root: that root has to issue the
 * new certificate, not the key itself.
 */
export function reissueSealCertificate(options: ReissueSealOptions): ReissuedSeal {
  const days = options.days ?? 1095;
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    throw new RangeError('days must be a whole number from 1 to 3650');
  }
  const now = options.now ?? new Date();
  const identity = readP12(options.p12, options.passphrase);
  const old = identity.certificate;
  if (identity.chain.length > 1 || !old.isIssuer(old)) {
    throw new SignError(
      'SEAL_FAILED',
      'This seal certificate was issued by a separate root certificate. Issue the new seal certificate from that root instead.',
      { option: 'p12', reason: 'not_self_signed' },
    );
  }

  const notBefore = new Date(now.getTime() - 5 * MINUTE_MS);
  const notAfter = new Date(now.getTime() + days * DAY_MS);
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = forge.pki.setRsaPublicKey(identity.key.n, identity.key.e);
  certificate.serialNumber = `01${randomBytes(15).toString('hex')}`;
  certificate.validity.notBefore = notBefore;
  certificate.validity.notAfter = notAfter;
  certificate.setSubject(old.subject.attributes);
  certificate.setIssuer(old.subject.attributes);
  certificate.setExtensions([
    { name: 'basicConstraints', critical: true, cA: false },
    { name: 'keyUsage', critical: true, digitalSignature: true, nonRepudiation: true },
    { name: 'extKeyUsage', [DOCUMENT_SIGNING]: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  certificate.sign(identity.key, forge.md.sha256.create());

  // 3DES, so every PKCS#12 reader can open the file, like the one the deploy guide makes.
  const file = forge.pkcs12.toPkcs12Asn1(identity.key, [certificate], options.passphrase, {
    algorithm: '3des',
    friendlyName: 'Codevibe Sign seal',
  });
  const p12 = new Uint8Array(Buffer.from(forge.asn1.toDer(file).getBytes(), 'binary'));
  // The file is read back and checked the way the server checks it at start-up, so a file
  // that would not seal is never written.
  assertSealIdentity(readP12(p12, options.passphrase), now, false);

  return {
    p12,
    certificatePem: forge.pki.certificateToPem(certificate),
    sha256: fingerprint(certificate),
    notBefore,
    notAfter,
    previous: { pem: forge.pki.certificateToPem(old), sha256: fingerprint(old) },
  };
}
