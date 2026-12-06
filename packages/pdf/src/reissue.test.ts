import { X509Certificate } from 'node:crypto';
import forge from 'node-forge';
import { describe, expect, it } from 'vitest';
import { SignError } from '@codevibe_technology/sign-core';
import { reissueSealCertificate } from './reissue';
import { seal } from './seal';
import { A4, makePdf } from './testing/fixtures';
import { createTestCa, createTestP12 } from './testing/p12';
import { sealCertificate, verify } from './trust';

/** A seal certificate as the first hosted one was made: self-signed, CA:TRUE, email too. */
function wideSeal(passphrase: string) {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  certificate.serialNumber = '01ab';
  certificate.validity.notBefore = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  certificate.validity.notAfter = new Date(Date.now() + 700 * 24 * 60 * 60 * 1000);
  const subject = [
    { name: 'commonName', value: 'Codevibe Sign' },
    { name: 'organizationName', value: 'Codevibe Technology' },
    { name: 'countryName', value: 'IN' },
  ];
  certificate.setSubject(subject);
  certificate.setIssuer(subject);
  certificate.setExtensions([
    { name: 'basicConstraints', cA: true },
    { name: 'keyUsage', digitalSignature: true, nonRepudiation: true, keyCertSign: true },
    { name: 'extKeyUsage', emailProtection: true, '1.3.6.1.5.5.7.3.36': true },
  ]);
  certificate.sign(keys.privateKey, forge.md.sha256.create());
  const file = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [certificate], passphrase, {
    algorithm: '3des',
  });
  return {
    p12: new Uint8Array(Buffer.from(forge.asn1.toDer(file).getBytes(), 'binary')),
    pem: forge.pki.certificateToPem(certificate),
  };
}

describe('reissueSealCertificate', () => {
  const passphrase = 'a passphrase for tests';
  const now = new Date();

  it('issues a seal-only certificate for the same key and keeps the old one for trust', async () => {
    const old = wideSeal(passphrase);
    const made = reissueSealCertificate({ p12: old.p12, passphrase, now });

    const before = new X509Certificate(old.pem);
    const after = new X509Certificate(made.certificatePem);
    // The same key and the same name; another certificate.
    expect(after.publicKey.export({ type: 'spki', format: 'pem' })).toBe(
      before.publicKey.export({ type: 'spki', format: 'pem' }),
    );
    expect(after.subject).toBe(before.subject);
    expect(made.sha256).not.toBe(made.previous.sha256);
    expect(made.previous.sha256).toBe(sealCertificate({ p12: old.p12, passphrase }).sha256);
    expect(sealCertificate({ p12: made.p12, passphrase }).sha256).toBe(made.sha256);

    // The profile: not a CA, signatures only, document signing only.
    expect(before.ca).toBe(true);
    expect(after.ca).toBe(false);
    expect(after.keyUsage).toEqual(['1.3.6.1.5.5.7.3.36']);
    const parsed = forge.pki.certificateFromPem(made.certificatePem);
    const usage = parsed.getExtension('keyUsage') as Record<string, unknown>;
    expect(usage.critical).toBe(true);
    expect(
      [
        'digitalSignature',
        'nonRepudiation',
        'keyEncipherment',
        'dataEncipherment',
        'keyAgreement',
        'keyCertSign',
        'cRLSign',
      ].filter((name) => usage[name] === true),
    ).toEqual(['digitalSignature', 'nonRepudiation']);
    expect((parsed.getExtension('basicConstraints') as Record<string, unknown>).critical).toBe(
      true,
    );
    expect(made.notAfter.getTime()).toBe(now.getTime() + 1095 * 24 * 60 * 60 * 1000);

    // It seals, and a file sealed before the swap still verifies beside it.
    const pdf = await makePdf([{ size: A4 }]);
    const sealedBefore = await seal(pdf, { p12: old.p12, passphrase, signingTime: now });
    const sealedAfter = await seal(pdf, { p12: made.p12, passphrase, signingTime: now });
    const trust = { fingerprints: [made.sha256, made.previous.sha256] };
    expect((await verify(sealedAfter, { trust })).valid).toBe(true);
    expect((await verify(sealedBefore, { trust })).valid).toBe(true);
    expect((await verify(sealedBefore, { trust: { fingerprints: [made.sha256] } })).reason).toBe(
      'untrusted_signer',
    );
  });

  it('refuses a certificate issued by a separate root, and a wrong passphrase', () => {
    const root = createTestCa();
    const leaf = createTestP12({ profile: 'seal-leaf', issuer: root });
    try {
      reissueSealCertificate({ p12: leaf.p12, passphrase: leaf.passphrase, now });
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(SignError);
      expect((error as SignError).details).toMatchObject({ reason: 'not_self_signed' });
    }
    expect(() =>
      reissueSealCertificate({ p12: wideSeal(passphrase).p12, passphrase: 'wrong', now }),
    ).toThrow(/could not be opened/);
    expect(() =>
      reissueSealCertificate({ p12: wideSeal(passphrase).p12, passphrase, days: 0 }),
    ).toThrow(RangeError);
  });
});
