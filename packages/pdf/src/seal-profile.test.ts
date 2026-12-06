import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import forge from 'node-forge';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { beforeAll, describe, expect, it } from 'vitest';
import { SignError } from '@codevibe_technology/sign-core';
import { countersign } from './countersign';
import { signatureKind } from './placeholder';
import { seal } from './seal';
import { cscSigner, p12Signer, pkcs11Signer, type SealProvider } from './signer';
import { A4, makePdf } from './testing/fixtures';
import { createTestCa, createTestP12, type TestCa, type TestP12 } from './testing/p12';
import { verify } from './trust';
import { verifySeal } from './verify';

let pdf: Uint8Array;
let identity: TestP12;
let root: TestCa;

beforeAll(async () => {
  pdf = await makePdf([{ size: A4 }, { size: A4 }]);
  identity = createTestP12({ profile: 'seal-leaf' });
  root = createTestCa();
});

/** A file that already carries one signature and allows another. */
const signedOnce = () =>
  seal(pdf, { p12: identity.p12, passphrase: identity.passphrase, certify: false });

async function rejection(promise: Promise<unknown>): Promise<SignError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(SignError);
  return error as SignError;
}

const name = (value: string) => PDFName.of(value);

async function signatureDictionaries(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  const form = doc.catalog.lookup(name('AcroForm'), PDFDict);
  const field = form.lookup(name('Fields'), PDFArray).lookup(0, PDFDict);
  const valueRef = field.get(name('V')) as PDFRef;
  return { doc, signature: doc.context.lookup(valueRef, PDFDict), valueRef };
}

/** Certificates embedded in the seal's CMS, leaf first. */
function embeddedCertificates(bytes: Uint8Array): forge.pki.Certificate[] {
  const text = Buffer.from(bytes).toString('latin1');
  const [, start, length] = /\/ByteRange \[(\d+) (\d+)/.exec(text)!.map(Number);
  const hex = text.slice(start! + length! + 1, text.indexOf('>', start! + length!));
  const message = forge.pkcs7.messageFromAsn1(
    forge.asn1.fromDer(Buffer.from(hex.replace(/(00)+$/, ''), 'hex').toString('binary'), false),
  ) as unknown as { certificates: forge.pki.Certificate[] };
  return message.certificates;
}

describe('certification signature (DocMDP)', () => {
  it('certifies the file with DocMDP P=1 when the seal is the first signature', async () => {
    const sealed = await seal(pdf, { p12: identity.p12, passphrase: identity.passphrase });
    const { doc, signature, valueRef } = await signatureDictionaries(sealed);
    const perms = doc.catalog.lookup(name('Perms'), PDFDict);
    expect(perms.get(name('DocMDP'))).toBe(valueRef);

    const reference = signature.lookup(name('Reference'), PDFArray).lookup(0, PDFDict);
    expect(reference.get(name('Type'))).toBe(name('SigRef'));
    expect(reference.get(name('TransformMethod'))).toBe(name('DocMDP'));
    const params = reference.lookup(name('TransformParams'), PDFDict);
    expect(params.get(name('Type'))).toBe(name('TransformParams'));
    expect(params.lookup(name('P'), PDFNumber).asNumber()).toBe(1);
    expect(params.get(name('V'))).toBe(name('1.2'));
    expect(signature.get(name('SubFilter'))).toBe(name('ETSI.CAdES.detached'));
    expect((await verifySeal(sealed)).valid).toBe(true);
  });

  it('makes an approval signature when certification is turned off', async () => {
    const sealed = await seal(pdf, {
      p12: identity.p12,
      passphrase: identity.passphrase,
      certify: false,
    });
    const { doc, signature } = await signatureDictionaries(sealed);
    expect(doc.catalog.get(name('Perms'))).toBeUndefined();
    expect(signature.get(name('Reference'))).toBeUndefined();
    expect((await verifySeal(sealed)).valid).toBe(true);
  });

  it('only certifies the first signature in a file', () => {
    expect(signatureKind(0, true)).toBe('certification');
    expect(signatureKind(1, true)).toBe('approval');
    expect(signatureKind(0, false)).toBe('approval');
  });
});

describe('seal certificate profile', () => {
  it('seals with a leaf issued by a private root and embeds the chain', async () => {
    const leaf = createTestP12({ commonName: 'Seal Leaf', issuer: root, profile: 'seal-leaf' });
    const sealed = await seal(pdf, { p12: leaf.p12, passphrase: leaf.passphrase });
    const certificates = embeddedCertificates(sealed);
    expect(certificates.map((cert) => cert.subject.getField('CN')?.value)).toEqual([
      'Seal Leaf',
      'Codevibe Test Root',
    ]);
    const result = await verify(sealed, { trust: { roots: [root.certificatePem] } });
    expect(result).toMatchObject({ valid: true, trustedBy: 'root' });
  });

  it('keeps unrelated certificates in the file out of the seal', async () => {
    const mixed = createTestP12({ withExtraCertificate: true, commonName: 'Only Me' });
    const sealed = await seal(pdf, { p12: mixed.p12, passphrase: mixed.passphrase });
    expect(embeddedCertificates(sealed)).toHaveLength(1);
  });

  it('still accepts the older single self-signed certificate with CA:TRUE', async () => {
    const legacy = createTestP12({ profile: 'self-signed-ca' });
    const sealed = await seal(pdf, { p12: legacy.p12, passphrase: legacy.passphrase });
    expect((await verifySeal(sealed)).valid).toBe(true);
  });

  it('refuses a CA certificate issued by a root as the seal', async () => {
    const leaf = createTestP12({ issuer: root, profile: 'ca-leaf' });
    const error = await rejection(seal(pdf, { p12: leaf.p12, passphrase: leaf.passphrase }));
    expect(error.code).toBe('SEAL_FAILED');
    expect(error.details).toMatchObject({ reason: 'ca_certificate' });
  });

  it('refuses a certificate whose extended key usage is not document signing', async () => {
    const server = createTestP12({ profile: 'server-auth' });
    const error = await rejection(seal(pdf, { p12: server.p12, passphrase: server.passphrase }));
    expect(error.details).toMatchObject({ reason: 'extended_key_usage' });
  });

  it('refuses a chain whose issuer did not sign the seal certificate', async () => {
    const leaf = p12Signer({ p12: identity.p12, passphrase: identity.passphrase });
    const other = createTestCa('Some Other Root');
    const broken: SealProvider = {
      kind: 'custom',
      certificateChain: async () => [
        ...(await leaf.certificateChain()),
        new Uint8Array(
          Buffer.from(
            forge.asn1.toDer(forge.pki.certificateToAsn1(other.certificate)).getBytes(),
            'binary',
          ),
        ),
      ],
      sign: (data) => leaf.sign(data),
    };
    const error = await rejection(seal(pdf, { signer: broken }));
    expect(error.details).toMatchObject({ reason: 'chain' });
  });
});

describe('seal providers', () => {
  it('signs through any SealProvider', async () => {
    const inner = p12Signer({ p12: identity.p12, passphrase: identity.passphrase });
    const calls: number[] = [];
    const custom: SealProvider = {
      kind: 'custom',
      certificateChain: () => inner.certificateChain(),
      sign: async (data) => {
        calls.push(data.length);
        return inner.sign(data);
      },
    };
    const sealed = await seal(pdf, { signer: custom });
    expect(calls).toHaveLength(1);
    const result = await verify(sealed, { trust: { certificates: [identity.certificatePem] } });
    expect(result.valid).toBe(true);
  });

  it.each([
    ['pkcs11', pkcs11Signer({ module: '/usr/lib/softhsm/libsofthsm2.so' })],
    [
      'csc',
      cscSigner({
        serviceUrl: 'https://cs.example.com/csc/v1',
        credentialId: 'x',
        accessToken: 't',
      }),
    ],
  ])('reports the %s provider as not configured', async (kind, signer) => {
    const error = await rejection(seal(pdf, { signer }));
    expect(error.code).toBe('SEAL_FAILED');
    expect(error.message).toMatch(/not configured/);
    expect(error.details).toEqual({ option: 'signer', provider: kind });
  });

  it('reports a signer that cannot be reached as signer_unavailable', async () => {
    const inner = p12Signer({ p12: identity.p12, passphrase: identity.passphrase });
    const offline: SealProvider = {
      kind: 'remote',
      certificateChain: () => inner.certificateChain(),
      sign: async () => {
        throw new Error('connect ECONNREFUSED 203.0.113.9:443');
      },
    };
    for (const run of [
      seal(pdf, { signer: offline }),
      countersign(await signedOnce(), { signer: offline }),
    ]) {
      const error = await rejection(run);
      expect(error.code).toBe('SEAL_FAILED');
      expect(error.details).toEqual({
        option: 'signer',
        provider: 'remote',
        reason: 'signer_unavailable',
        cause: 'connect ECONNREFUSED 203.0.113.9:443',
      });
    }
    const noChain: SealProvider = {
      kind: 'remote',
      certificateChain: async () => {
        throw new Error('timeout');
      },
      sign: (data) => inner.sign(data),
    };
    const error = await rejection(seal(pdf, { signer: noChain }));
    expect(error.details).toMatchObject({ reason: 'signer_unavailable', provider: 'remote' });
  });

  it('keeps a SignError the signer throws', async () => {
    const inner = p12Signer({ p12: identity.p12, passphrase: identity.passphrase });
    const refusing: SealProvider = {
      kind: 'remote',
      certificateChain: () => inner.certificateChain(),
      sign: async () => {
        throw new SignError('SEAL_FAILED', 'This key may not seal any more.', {
          reason: 'revoked',
        });
      },
    };
    const error = await rejection(seal(pdf, { signer: refusing }));
    expect(error.message).toBe('This key may not seal any more.');
    expect(error.details).toEqual({ reason: 'revoked' });
  });

  it('refuses a signature the seal certificate did not make', async () => {
    const inner = p12Signer({ p12: identity.p12, passphrase: identity.passphrase });
    const stranger = createTestP12({ commonName: 'Stranger' });
    const strangerKey = p12Signer({ p12: stranger.p12, passphrase: stranger.passphrase });
    const answers: [string, SealProvider['sign']][] = [
      ['another key', (data) => strangerKey.sign(data)],
      ['other data', () => inner.sign(new Uint8Array([1, 2, 3]))],
      ['no signature', async () => new Uint8Array(256)],
      ['nothing', async () => new Uint8Array(0)],
    ];
    for (const [what, sign] of answers) {
      const wrong: SealProvider = {
        kind: 'remote',
        certificateChain: () => inner.certificateChain(),
        sign,
      };
      for (const run of [
        seal(pdf, { signer: wrong }),
        countersign(await signedOnce(), { signer: wrong }),
      ]) {
        const error = await rejection(run);
        expect({ what, code: error.code, details: error.details }).toEqual({
          what,
          code: 'SEAL_FAILED',
          details: { option: 'signer', reason: 'signature_mismatch' },
        });
      }
    }
  });

  it('seals a document digest sent from elsewhere with attributes it builds itself', async () => {
    const holder = p12Signer({ p12: identity.p12, passphrase: identity.passphrase });
    const signingTime = new Date('2026-12-06T08:30:00.000Z');

    // A server without the key seals through one that has it, sending the document digest.
    const sent: Uint8Array[] = [];
    const attributes: Uint8Array[] = [];
    const remote: SealProvider = {
      kind: 'remote',
      certificateChain: () => holder.certificateChain(),
      sign: async () => {
        throw new Error('sign() must not be used when the signer builds the attributes');
      },
      signDocumentDigest: async (sha256) => {
        sent.push(sha256);
        const sealed = await holder.sealDocumentDigest(sha256, { signingTime });
        attributes.push(sealed.signedAttributes);
        return sealed;
      },
    };
    const files = [
      await seal(pdf, { signer: remote }),
      await countersign(await signedOnce(), { signer: remote }),
    ];
    for (const [index, sealed] of files.entries()) {
      const result = await verify(sealed, {
        trust: { certificates: [identity.certificatePem] },
        allowEarlierSignatures: true,
      });
      expect(result.valid).toBe(true);
      // The time of the seal is the key holder's clock, inside what was signed.
      expect(result.signedAt).toBe(signingTime.toISOString());
      // The verifier names the seal by the digest of the attributes the key holder signed:
      // what a signing service that logs its seals looks the file up by.
      expect(result.signedDigest).toBe(
        createHash('sha256').update(attributes[index]!).digest('hex'),
      );
    }
    expect(sent).toHaveLength(2);
    expect(sent[0]).toHaveLength(32);
  });

  it('gives a key holder no way to sign a digest of the caller’s choosing', async () => {
    const holder = p12Signer({ p12: identity.p12, passphrase: identity.passphrase });
    // The raw digest oracle is gone.
    expect((holder as unknown as Record<string, unknown>).signDigest).toBeUndefined();

    // What an attacker would like signed: the hash of bytes of their own, for example
    // signed attributes with a signing time of their choosing, or a certificate.
    const chosen = Buffer.from('attributes, a certificate or anything else an attacker built');
    const digest = new Uint8Array(createHash('sha256').update(chosen).digest());
    const { signedAttributes, signature } = await holder.sealDocumentDigest(digest, {
      signingTime: new Date('2026-12-06T08:30:00.000Z'),
    });
    const key = createPublicKey(identity.certificatePem);
    // The signature is over the attributes the holder built, never over the chosen bytes.
    expect(cryptoVerify('sha256', chosen, key, signature)).toBe(false);
    expect(cryptoVerify('sha256', signedAttributes, key, signature)).toBe(true);

    // And those attributes are a SET of exactly four, in which the caller's 32 bytes are
    // only the message digest.
    const set = forge.asn1.fromDer(Buffer.from(signedAttributes).toString('binary'));
    expect(set.type).toBe(forge.asn1.Type.SET);
    const found = (set.value as forge.asn1.Asn1[]).map((attribute) => {
      const [type, values] = attribute.value as forge.asn1.Asn1[];
      return {
        oid: forge.asn1.derToOid(type!.value as string),
        value: (values!.value as forge.asn1.Asn1[])[0]!,
      };
    });
    expect(found.map((entry) => entry.oid).sort()).toEqual(
      [
        '1.2.840.113549.1.9.3',
        '1.2.840.113549.1.9.4',
        '1.2.840.113549.1.9.5',
        '1.2.840.113549.1.9.16.2.47',
      ].sort(),
    );
    const byOid = (oid: string) => found.find((entry) => entry.oid === oid)!.value;
    expect(forge.asn1.derToOid(byOid('1.2.840.113549.1.9.3').value as string)).toBe(
      '1.2.840.113549.1.7.1',
    );
    expect(Buffer.from(byOid('1.2.840.113549.1.9.4').value as string, 'binary')).toEqual(
      Buffer.from(digest),
    );
    expect(
      forge.asn1.utcTimeToDate(byOid('1.2.840.113549.1.9.5').value as string).toISOString(),
    ).toBe('2026-12-06T08:30:00.000Z');
  });

  it('refuses signed attributes that are not a seal of this document', async () => {
    const holder = p12Signer({ p12: identity.p12, passphrase: identity.passphrase });
    const stranger = createTestP12({ profile: 'seal-leaf', commonName: 'Stranger' });
    const strangerKey = p12Signer({ p12: stranger.p12, passphrase: stranger.passphrase });
    const resign = async (attributes: forge.asn1.Asn1) => {
      const signedAttributes = new Uint8Array(
        Buffer.from(forge.asn1.toDer(attributes).getBytes(), 'binary'),
      );
      return { signedAttributes, signature: await holder.sign(signedAttributes) };
    };
    const parsed = async (sha256: Uint8Array) =>
      forge.asn1.fromDer(
        Buffer.from((await holder.sealDocumentDigest(sha256)).signedAttributes).toString('binary'),
      );
    const extra = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OID,
        false,
        forge.asn1.oidToDer('1.2.840.113549.1.9.16.2.15').getBytes(),
      ),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
      ]),
    ]);
    const answers: [string, NonNullable<SealProvider['signDocumentDigest']>][] = [
      ['another document', () => holder.sealDocumentDigest(new Uint8Array(32).fill(7))],
      ['another certificate', (sha256) => strangerKey.sealDocumentDigest(sha256)],
      [
        'one attribute more',
        async (sha256) => {
          const set = await parsed(sha256);
          (set.value as forge.asn1.Asn1[]).push(extra);
          return resign(set);
        },
      ],
      [
        'one attribute less',
        async (sha256) => {
          const set = await parsed(sha256);
          (set.value as forge.asn1.Asn1[]).pop();
          return resign(set);
        },
      ],
      [
        'not DER',
        async () => ({
          signedAttributes: new Uint8Array([1, 2, 3]),
          signature: new Uint8Array(256),
        }),
      ],
    ];
    for (const [what, signDocumentDigest] of answers) {
      const wrong: SealProvider = {
        kind: 'remote',
        certificateChain: () => holder.certificateChain(),
        sign: (data) => holder.sign(data),
        signDocumentDigest,
      };
      const error = await rejection(seal(pdf, { signer: wrong }));
      expect({ what, code: error.code, details: error.details }).toEqual({
        what,
        code: 'SEAL_FAILED',
        details: { option: 'signer', reason: 'signed_attributes_mismatch' },
      });
    }

    // Right attributes, signature by another key: refused as before.
    const forged: SealProvider = {
      kind: 'remote',
      certificateChain: () => holder.certificateChain(),
      sign: (data) => holder.sign(data),
      signDocumentDigest: async (sha256) => {
        const sealed = await holder.sealDocumentDigest(sha256);
        return { ...sealed, signature: await strangerKey.sign(sealed.signedAttributes) };
      },
    };
    expect((await rejection(seal(pdf, { signer: forged }))).details).toEqual({
      option: 'signer',
      reason: 'signature_mismatch',
    });
  });

  it('keeps the signing time out of a seal made with a key held here', async () => {
    // A local seal has no signing-time attribute; one made by a key holder for someone else
    // always has. So the two can never be the same signed bytes.
    const sealed = await seal(pdf, { p12: identity.p12, passphrase: identity.passphrase });
    expect(Buffer.from(sealed).includes(Buffer.from('2a864886f70d010905', 'hex'))).toBe(false);
  });

  it('reports no signed digest for a signature that does not check out', async () => {
    const sealed = await seal(pdf, { p12: identity.p12, passphrase: identity.passphrase });
    const broken = Uint8Array.from(sealed);
    const at = Buffer.from(broken).indexOf('%PDF-') + 20;
    broken[at] = broken[at]! ^ 0xff;
    const result = await verifySeal(broken);
    expect(result.valid).toBe(false);
    expect(result.signedDigest).toBeUndefined();
  });

  it('refuses a digest that is not 32 bytes', async () => {
    const holder = p12Signer({ p12: identity.p12, passphrase: identity.passphrase });
    for (const wrong of [new Uint8Array(0), new Uint8Array(20), new Uint8Array(64)]) {
      const error = await rejection(holder.sealDocumentDigest(wrong));
      expect(error.code).toBe('VALIDATION');
      expect(error.details).toEqual({ field: 'sha256' });
    }
    const notBytes = 'a'.repeat(32) as unknown as Uint8Array;
    expect((await rejection(holder.sealDocumentDigest(notBytes))).code).toBe('VALIDATION');
  });

  it('needs a p12 file or a signer', async () => {
    const error = await rejection(seal(pdf, {}));
    expect(error.code).toBe('SEAL_FAILED');
  });
});
