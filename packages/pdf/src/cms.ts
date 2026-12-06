import { createHash } from 'node:crypto';
import forge from 'node-forge';
import { SignError } from '@codevibe_technology/sign-core';

const { asn1, pki } = forge;
const { Class, Type } = asn1;

export const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  signatureTimeStampToken: '1.2.840.113549.1.9.16.2.14',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
  sha256: '2.16.840.1.101.3.4.2.1',
  sha384: '2.16.840.1.101.3.4.2.2',
  sha512: '2.16.840.1.101.3.4.2.3',
  sha256WithRSA: '1.2.840.113549.1.1.11',
} as const;

const BAG = {
  key: '1.2.840.113549.1.12.10.1.1',
  shroudedKey: '1.2.840.113549.1.12.10.1.2',
  certificate: '1.2.840.113549.1.12.10.1.3',
} as const;

export interface SigningIdentity {
  key: forge.pki.rsa.PrivateKey;
  certificate: forge.pki.Certificate;
  /** The signing certificate first, then the certificates that issued it, in order. */
  chain: forge.pki.Certificate[];
}

const toBinary = (bytes: Uint8Array) => Buffer.from(bytes).toString('binary');
const fromBinary = (binary: string) => Buffer.from(binary, 'binary');

export function sha256Binary(data: Buffer | string): string {
  const input = typeof data === 'string' ? fromBinary(data) : data;
  return createHash('sha256').update(input).digest('binary');
}

function sameKey(key: forge.pki.rsa.PrivateKey, certificate: forge.pki.Certificate): boolean {
  const publicKey = certificate.publicKey as forge.pki.rsa.PublicKey;
  return (
    publicKey.n !== undefined &&
    key.n.compareTo(publicKey.n) === 0 &&
    key.e.compareTo(publicKey.e) === 0
  );
}

function selfIssued(certificate: forge.pki.Certificate): boolean {
  try {
    return certificate.isIssuer(certificate);
  } catch {
    return false;
  }
}

function signedBy(child: forge.pki.Certificate, issuer: forge.pki.Certificate): boolean {
  try {
    return issuer.issued(child) && issuer.verify(child);
  } catch {
    return false;
  }
}

/**
 * Orders certificates from the signing certificate up to its root, following verified issuer
 * signatures. Certificates that are not on that path are left out.
 */
export function certificatePath(
  leaf: forge.pki.Certificate,
  candidates: forge.pki.Certificate[],
): forge.pki.Certificate[] {
  const path = [leaf];
  let current = leaf;
  while (!selfIssued(current) && path.length <= candidates.length) {
    const issuer = candidates.find(
      (candidate) => !path.includes(candidate) && signedBy(current, candidate),
    );
    if (!issuer) break;
    path.push(issuer);
    current = issuer;
  }
  return path;
}

/** Opens a PKCS#12 file and finds the RSA key with its matching certificate and issuers. */
export function readP12(p12: Uint8Array, passphrase: string): SigningIdentity {
  let parsed: forge.pkcs12.Pkcs12Pfx;
  try {
    const der = forge.util.createBuffer(toBinary(p12));
    parsed = forge.pkcs12.pkcs12FromAsn1(asn1.fromDer(der), false, passphrase);
  } catch {
    throw new SignError(
      'SEAL_FAILED',
      'The sealing certificate could not be opened. Check the PKCS#12 file and its passphrase.',
      { option: 'p12' },
    );
  }

  const bags = (bagType: string): forge.pkcs12.Bag[] => parsed.getBags({ bagType })[bagType] ?? [];
  const keyBags = [...bags(BAG.shroudedKey), ...bags(BAG.key)];
  const key = keyBags.find((bag) => bag.key)?.key as forge.pki.rsa.PrivateKey | undefined;
  if (!key || typeof key.sign !== 'function') {
    throw new SignError('SEAL_FAILED', 'The PKCS#12 file has no RSA private key.', {
      option: 'p12',
    });
  }

  const certificates = bags(BAG.certificate)
    .map((bag) => bag.cert)
    .filter((cert): cert is forge.pki.Certificate => cert !== undefined);
  const certificate = certificates.find((cert) => sameKey(key, cert));
  if (!certificate) {
    throw new SignError('SEAL_FAILED', 'The PKCS#12 file has no certificate for its private key.', {
      option: 'p12',
    });
  }
  return { key, certificate, chain: certificatePath(certificate, certificates) };
}

const MIN_RSA_BITS = 2048;

/** Certificate signature algorithms accepted for a seal certificate: SHA-256 or stronger. */
const STRONG_CERTIFICATE_SIGNATURES = new Set([
  '1.2.840.113549.1.1.10',
  '1.2.840.113549.1.1.11',
  '1.2.840.113549.1.1.12',
  '1.2.840.113549.1.1.13',
]);

/**
 * Extended key usages that allow document signing: documentSigning (RFC 9336), Microsoft
 * document signing, Adobe authentic documents, email protection (common on older document
 * signing certificates) and anyExtendedKeyUsage. forge names the ones it knows.
 */
const DOCUMENT_SIGNING_USAGES = [
  '1.3.6.1.5.5.7.3.36',
  '1.3.6.1.4.1.311.10.3.12',
  '1.2.840.113583.1.1.5',
  'emailProtection',
  '1.3.6.1.5.5.7.3.4',
  '2.5.29.37.0',
];

function refuse(message: string, details: Record<string, unknown>): never {
  throw new SignError('SEAL_FAILED', message, { option: 'p12', ...details });
}

function assertValidAt(certificate: forge.pki.Certificate, at: Date, role: string): void {
  const { notBefore, notAfter } = certificate.validity;
  if (at < notBefore || at > notAfter) {
    refuse(
      `The ${role} is valid from ${notBefore.toISOString()} to ${notAfter.toISOString()}, not at the signing time.`,
      { notBefore: notBefore.toISOString(), notAfter: notAfter.toISOString() },
    );
  }
}

/**
 * Checks what the seal certificate may be used for. A single self-signed certificate is
 * accepted even when it says CA:TRUE, as older installs generated it that way. A certificate
 * issued by a CA must be an end-entity one (CA:FALSE). When key usage or extended key usage
 * are present they must allow signing documents.
 */
function assertSealProfile(certificate: forge.pki.Certificate): void {
  const constraints = certificate.getExtension('basicConstraints') as { cA?: boolean } | null;
  if (constraints?.cA && !selfIssued(certificate)) {
    refuse(
      'The sealing certificate is a CA certificate. Issue a separate seal certificate with CA:FALSE from your root.',
      { reason: 'ca_certificate' },
    );
  }
  const usage = certificate.getExtension('keyUsage') as {
    digitalSignature?: boolean;
    nonRepudiation?: boolean;
  } | null;
  if (usage && !usage.digitalSignature && !usage.nonRepudiation) {
    refuse(
      'The sealing certificate does not allow digital signatures. Its key usage needs digitalSignature and nonRepudiation.',
      { reason: 'key_usage' },
    );
  }
  const extended = certificate.getExtension('extKeyUsage') as Record<string, unknown> | null;
  if (extended && !DOCUMENT_SIGNING_USAGES.some((name) => extended[name] === true)) {
    refuse(
      'The sealing certificate is not for document signing. Its extended key usage needs documentSigning (1.3.6.1.5.5.7.3.36) or msDocumentSigning (1.3.6.1.4.1.311.10.3.12).',
      { reason: 'extended_key_usage' },
    );
  }
}

/**
 * Refuses a chain that should not seal documents: an RSA key under 2048 bits, a certificate
 * signed with SHA-1 or MD5 (unless `allowWeak`), certificates not valid at `at`, a seal
 * certificate whose usage does not allow document signing, and issuers that did not sign the
 * certificate below them. `chain` starts with the seal certificate.
 */
export function assertSealChain(
  chain: forge.pki.Certificate[],
  at: Date,
  allowWeak: boolean,
): void {
  const [certificate, ...issuers] = chain;
  if (!certificate) {
    throw new SignError('SEAL_FAILED', 'The signer returned no seal certificate.', {
      option: 'signer',
    });
  }
  const publicKey = certificate.publicKey as Partial<forge.pki.rsa.PublicKey>;
  if (!publicKey.n) {
    refuse('The sealing certificate does not hold an RSA key.', { reason: 'key_type' });
  }
  const bits = publicKey.n.bitLength();
  if (!allowWeak && bits < MIN_RSA_BITS) {
    refuse(`The sealing key is RSA-${bits}. Use an RSA key of at least ${MIN_RSA_BITS} bits.`, {
      keyBits: bits,
    });
  }
  const algorithm = certificate.signatureOid ?? '';
  if (!allowWeak && !STRONG_CERTIFICATE_SIGNATURES.has(algorithm)) {
    refuse(
      'The sealing certificate is signed with a weak algorithm. Use a certificate signed with SHA-256 or stronger.',
      { signatureAlgorithm: algorithm },
    );
  }
  assertValidAt(certificate, at, 'sealing certificate');
  assertSealProfile(certificate);

  let child = certificate;
  for (const issuer of issuers) {
    if (!signedBy(child, issuer)) {
      refuse('A certificate in the seal chain did not issue the one before it.', {
        reason: 'chain',
      });
    }
    const constraints = issuer.getExtension('basicConstraints') as { cA?: boolean } | null;
    if (!constraints?.cA) {
      refuse('A certificate in the seal chain is not a CA certificate.', { reason: 'chain' });
    }
    assertValidAt(issuer, at, 'issuing certificate of the seal');
    child = issuer;
  }
}

/** `assertSealChain` for an identity read from a PKCS#12 file. */
export function assertSealIdentity(identity: SigningIdentity, at: Date, allowWeak: boolean): void {
  const bits = identity.key.n.bitLength();
  if (!allowWeak && bits < MIN_RSA_BITS) {
    refuse(`The sealing key is RSA-${bits}. Use an RSA key of at least ${MIN_RSA_BITS} bits.`, {
      keyBits: bits,
    });
  }
  assertSealChain(identity.chain, at, allowWeak);
}

export function certificateDer(certificate: forge.pki.Certificate): string {
  return asn1.toDer(pki.certificateToAsn1(certificate)).getBytes();
}

export const oid = (value: string) =>
  asn1.create(Class.UNIVERSAL, Type.OID, false, asn1.oidToDer(value).getBytes());
export const nullValue = () => asn1.create(Class.UNIVERSAL, Type.NULL, false, '');
export const sequence = (items: forge.asn1.Asn1[]) =>
  asn1.create(Class.UNIVERSAL, Type.SEQUENCE, true, items);
export const set = (items: forge.asn1.Asn1[]) =>
  asn1.create(Class.UNIVERSAL, Type.SET, true, items);
export const octets = (binary: string) =>
  asn1.create(Class.UNIVERSAL, Type.OCTETSTRING, false, binary);
export const integer = (binary: string) =>
  asn1.create(Class.UNIVERSAL, Type.INTEGER, false, binary);
export const algorithm = (value: string) => sequence([oid(value), nullValue()]);
export const attribute = (type: string, value: forge.asn1.Asn1) =>
  sequence([oid(type), set([value])]);

/** forge accepts an options object here, though its type definitions only declare a boolean. */
const fromDerWith = asn1.fromDer as unknown as (
  bytes: string,
  options: { strict: boolean; parseAllBytes: boolean; decodeBitStrings: boolean },
) => forge.asn1.Asn1;

/**
 * Parses DER that is embedded again unchanged, such as a timestamp token. Refuses input that
 * would not encode back to the same bytes (BER, trailing data), so nothing it covers shifts.
 */
export function parseDerExact(binary: string): forge.asn1.Asn1 {
  const node = fromDerWith(binary, { strict: true, parseAllBytes: true, decodeBitStrings: false });
  if (asn1.toDer(node).getBytes() !== binary) {
    throw new Error('The structure is not in DER form.');
  }
  return node;
}

/** The certificate's own encoded TBSCertificate fields, so issuer and serial match byte for byte. */
function tbsFields(certificate: forge.pki.Certificate): forge.asn1.Asn1[] {
  const cached = (certificate as { tbsCertificate?: forge.asn1.Asn1 }).tbsCertificate;
  const tbs = cached ?? asn1.fromDer(certificateDer(certificate)).value[0];
  if (!tbs || typeof tbs === 'string') {
    return [];
  }
  const fields = tbs.value as forge.asn1.Asn1[];
  const hasVersion = fields[0]?.tagClass === Class.CONTEXT_SPECIFIC && fields[0]?.type === 0;
  return hasVersion ? fields.slice(1) : fields;
}

export function serialNumber(certificate: forge.pki.Certificate): forge.asn1.Asn1 {
  const serial = tbsFields(certificate)[0];
  return serial ?? integer(forge.util.hexToBytes(certificate.serialNumber));
}

export function issuerName(certificate: forge.pki.Certificate): forge.asn1.Asn1 {
  return tbsFields(certificate)[2] ?? pki.distinguishedNameToAsn1(certificate.issuer);
}

/** ESS signing-certificate-v2, which binds the signer certificate into the signed attributes. */
export function signingCertificateV2(
  certificate: forge.pki.Certificate,
  der = certificateDer(certificate),
): forge.asn1.Asn1 {
  const certHash = sha256Binary(der);
  const issuerSerial = sequence([
    sequence([asn1.create(Class.CONTEXT_SPECIFIC, 4, true, [issuerName(certificate)])]),
    serialNumber(certificate),
  ]);
  return sequence([sequence([sequence([octets(certHash), issuerSerial])])]);
}

/** DER requires the members of a SET OF in ascending order of their encodings. */
export function derSorted(items: forge.asn1.Asn1[]): forge.asn1.Asn1[] {
  return items
    .map((item) => ({ item, der: asn1.toDer(item).getBytes() }))
    .sort((a, b) => (a.der < b.der ? -1 : a.der > b.der ? 1 : 0))
    .map(({ item }) => item);
}

export interface CadesInput {
  /** The seal certificate first, then its issuers. */
  chain: forge.pki.Certificate[];
  /** `chain` as the DER (binary strings) the signer handed over; embedded unchanged. */
  chainDer: string[];
  /** Signs the DER of the signed attributes with SHA-256 and RSA; returns the raw signature. */
  sign(data: Uint8Array): Promise<Uint8Array>;
  /**
   * For a signer that builds the signed attributes itself, such as a seal service: it gets the
   * SHA-256 of the signed content and returns its own signed attributes (DER) with the
   * signature over them. Used in place of `sign` when given; the attributes are checked
   * before they are embedded.
   */
  signDocumentDigest?(sha256: Uint8Array): Promise<SealedDigest>;
  /**
   * Returns an RFC 3161 timestamp token (DER) over the signature value, or null to leave the
   * signature without one.
   */
  timestamp?(signature: Uint8Array): Promise<Uint8Array | null>;
}

/** What a signer that builds the signed attributes itself returns for one document digest. */
export interface SealedDigest {
  /** The signed attributes as the DER of their `SET OF Attribute`, the bytes that were signed. */
  signedAttributes: Uint8Array;
  /** The raw RSASSA-PKCS1-v1_5 SHA-256 signature over `signedAttributes`. */
  signature: Uint8Array;
}

const SHA256_BYTES = 32;

function timeValue(date: Date): forge.asn1.Asn1 {
  // RFC 5652: UTCTime through 2049, GeneralizedTime after.
  return date.getUTCFullYear() < 2050
    ? asn1.create(Class.UNIVERSAL, Type.UTCTIME, false, asn1.dateToUtcTime(date))
    : asn1.create(Class.UNIVERSAL, Type.GENERALIZEDTIME, false, asn1.dateToGeneralizedTime(date));
}

/**
 * The signed attributes of a seal made for someone else's document: content-type `id-data`,
 * the document's message digest, the signing time and signing-certificate-v2. The only thing
 * the other side chooses is the 32-byte digest, so a key that signs nothing but these can
 * never be made to sign a certificate, a revocation list or attributes of another shape.
 * Returns the DER of the `SET OF Attribute`.
 */
export function sealAttributesDer(
  certificate: forge.pki.Certificate,
  documentDigest: Uint8Array,
  signingTime: Date,
  der = certificateDer(certificate),
): Uint8Array {
  if (!(documentDigest instanceof Uint8Array) || documentDigest.length !== SHA256_BYTES) {
    throw new SignError('VALIDATION', 'A SHA-256 digest is 32 bytes.', { field: 'sha256' });
  }
  if (!(signingTime instanceof Date) || Number.isNaN(signingTime.getTime())) {
    throw new SignError('VALIDATION', 'The signing time is not a date.', { field: 'signingTime' });
  }
  const attributes = derSorted([
    attribute(OID.contentType, oid(OID.data)),
    attribute(OID.messageDigest, octets(toBinary(documentDigest))),
    attribute(OID.signingTime, timeValue(signingTime)),
    attribute(OID.signingCertificateV2, signingCertificateV2(certificate, der)),
  ]);
  return new Uint8Array(fromBinary(asn1.toDer(set(attributes)).getBytes()));
}

const derOf = (node: forge.asn1.Asn1) => asn1.toDer(node).getBytes();

/** How far a signer's signing time may be from this machine's clock. */
export const SEAL_TIME_TOLERANCE_MS = 10 * 60 * 1000;

/** `YYMMDDHHMMSSZ`, the one form DER allows for UTCTime; `YYYYMMDDHHMMSSZ` for the other. */
const UTC_TIME = /^\d{12}Z$/;
const GENERALIZED_TIME = /^\d{14}Z$/;

const universal = (node: forge.asn1.Asn1 | undefined, type: number, constructed: boolean) =>
  node !== undefined &&
  node.tagClass === Class.UNIVERSAL &&
  node.type === type &&
  node.constructed === constructed &&
  (constructed ? Array.isArray(node.value) : typeof node.value === 'string');

/**
 * Reads signed attributes a signer built and refuses anything but the four a seal carries,
 * each exactly as this document and this certificate need it: content-type `id-data`, this
 * content's digest, a signing time and signing-certificate-v2 of the seal certificate. The
 * signing time must be in its canonical form and within ten minutes of this machine's clock,
 * so a signer cannot back-date or post-date a seal. In the end the attributes must be, byte
 * for byte, the ones this library would build for that time: nothing about their encoding is
 * left to the signer. Returns the attributes for embedding as they were signed.
 */
function checkedSealAttributes(
  der: Uint8Array,
  certificate: forge.pki.Certificate,
  certificateBinary: string | undefined,
  contentDigest: string,
  now: Date,
): forge.asn1.Asn1[] {
  const wrong = (what: string) =>
    new SignError(
      'SEAL_FAILED',
      `The signer returned signed attributes that do not belong to this document: ${what}.`,
      { option: 'signer', reason: 'signed_attributes_mismatch' },
    );
  const binary = toBinary(der);
  let node: forge.asn1.Asn1;
  try {
    node = parseDerExact(binary);
  } catch {
    throw wrong('they are not DER');
  }
  if (!universal(node, Type.SET, true)) throw wrong('they are not a set of attributes');
  const entries = node.value as forge.asn1.Asn1[];
  const expected = new Map<string, string | null>([
    [OID.contentType, derOf(oid(OID.data))],
    [OID.messageDigest, derOf(octets(contentDigest))],
    [OID.signingCertificateV2, derOf(signingCertificateV2(certificate, certificateBinary))],
    [OID.signingTime, null],
  ]);
  const seen = new Set<string>();
  let signingTime: Date | null = null;
  for (const entry of entries) {
    if (!universal(entry, Type.SEQUENCE, true) || entry.value.length !== 2) {
      throw wrong('an attribute is malformed');
    }
    const [type, values] = entry.value as forge.asn1.Asn1[];
    if (
      !universal(type, Type.OID, false) ||
      !universal(values, Type.SET, true) ||
      values!.value.length !== 1
    ) {
      throw wrong('an attribute is malformed');
    }
    const value = (values!.value as forge.asn1.Asn1[])[0]!;
    const name = asn1.derToOid(type!.value as string);
    if (!expected.has(name) || seen.has(name)) {
      throw wrong(`attribute ${name} is not expected`);
    }
    seen.add(name);
    const want = expected.get(name);
    if (want !== null && derOf(value) !== want) {
      throw wrong(
        name === OID.messageDigest
          ? 'the message digest is not the digest of this document'
          : `attribute ${name} has another value`,
      );
    }
    if (name === OID.signingTime) {
      const text = typeof value.value === 'string' ? value.value : '';
      const at = universal(value, Type.UTCTIME, false)
        ? UTC_TIME.test(text)
          ? asn1.utcTimeToDate(text)
          : null
        : universal(value, Type.GENERALIZEDTIME, false)
          ? GENERALIZED_TIME.test(text)
            ? asn1.generalizedTimeToDate(text)
            : null
          : null;
      if (!at || Number.isNaN(at.getTime())) {
        throw wrong('the signing time is not a time in DER form');
      }
      signingTime = at;
    }
  }
  if (seen.size !== expected.size || !signingTime) throw wrong('an attribute is missing');
  if (Math.abs(signingTime.getTime() - now.getTime()) > SEAL_TIME_TOLERANCE_MS) {
    throw wrong(
      `the signing time ${signingTime.toISOString()} is more than ten minutes from this machine's clock; check the clock of this machine`,
    );
  }
  // Every node was checked one by one above so the message can say what is wrong. This last
  // comparison leaves no room for anything those checks did not think of: tag classes, the
  // order of the set, UTCTime where GeneralizedTime belongs, the form of a length.
  const canonical = toBinary(
    sealAttributesDer(
      certificate,
      new Uint8Array(fromBinary(contentDigest)),
      signingTime,
      certificateBinary,
    ),
  );
  if (canonical !== binary) throw wrong('they are not in the DER form of a seal');
  return entries;
}

/**
 * Refuses a signature value the seal certificate's key did not make over `data`: a signer that
 * answers with another key, or with something that is no signature, must never end up in a
 * file that then fails to verify.
 */
function assertSignedBy(
  certificate: forge.pki.Certificate,
  data: Buffer,
  signature: Uint8Array,
): void {
  const made = (): boolean => {
    try {
      const publicKey = certificate.publicKey as forge.pki.rsa.PublicKey;
      return publicKey.verify(sha256Binary(data), toBinary(signature));
    } catch {
      // forge throws on a value that is not a PKCS#1 signature at all.
      return false;
    }
  };
  if (!made()) {
    throw new SignError(
      'SEAL_FAILED',
      'The signer returned a signature that the seal certificate did not make.',
      { option: 'signer', reason: 'signature_mismatch' },
    );
  }
}

/**
 * Builds a detached CMS SignedData for PAdES (SubFilter ETSI.CAdES.detached): signed
 * attributes are content-type, message-digest and signing-certificate-v2, which is baseline
 * B-B. With a timestamp token the unsigned attribute signature-time-stamp is added, which
 * makes it B-T. The signing time lives in the signature dictionary's /M entry, as PAdES
 * requires. A signer that builds the attributes itself (`signDocumentDigest`) adds its own
 * signing-time attribute, because the time it vouches for is its own clock, not the caller's.
 */
export async function buildCadesSignature(content: Buffer, input: CadesInput): Promise<Buffer> {
  const [certificate] = input.chain;
  if (!certificate) {
    throw new SignError('SEAL_FAILED', 'The signer returned no seal certificate.', {
      option: 'signer',
    });
  }
  const contentDigest = sha256Binary(content);
  let signedAttributes: forge.asn1.Asn1[];
  let toSign: Buffer;
  let signature: Uint8Array;
  if (input.signDocumentDigest) {
    // The signer builds the attributes. They are embedded as they came, after checking that
    // they are a seal's attributes for this content and this certificate and nothing else.
    const sealed = await input.signDocumentDigest(new Uint8Array(fromBinary(contentDigest)));
    signedAttributes = checkedSealAttributes(
      sealed.signedAttributes,
      certificate,
      input.chainDer[0],
      contentDigest,
      new Date(),
    );
    toSign = Buffer.from(sealed.signedAttributes);
    signature = sealed.signature;
  } else {
    signedAttributes = derSorted([
      attribute(OID.contentType, oid(OID.data)),
      attribute(OID.messageDigest, octets(contentDigest)),
      attribute(OID.signingCertificateV2, signingCertificateV2(certificate, input.chainDer[0])),
    ]);
    toSign = fromBinary(asn1.toDer(set(signedAttributes)).getBytes());
    signature = await input.sign(new Uint8Array(toSign));
  }
  assertSignedBy(certificate, toSign, signature);
  const token = input.timestamp ? await input.timestamp(signature) : null;

  const signerInfo = sequence([
    integer(String.fromCharCode(1)),
    sequence([issuerName(certificate), serialNumber(certificate)]),
    algorithm(OID.sha256),
    asn1.create(Class.CONTEXT_SPECIFIC, 0, true, signedAttributes),
    algorithm(OID.sha256WithRSA),
    octets(toBinary(signature)),
    ...(token
      ? [
          asn1.create(Class.CONTEXT_SPECIFIC, 1, true, [
            attribute(OID.signatureTimeStampToken, parseDerExact(toBinary(token))),
          ]),
        ]
      : []),
  ]);

  const signedData = sequence([
    integer(String.fromCharCode(1)),
    set([algorithm(OID.sha256)]),
    sequence([oid(OID.data)]),
    asn1.create(
      Class.CONTEXT_SPECIFIC,
      0,
      true,
      input.chainDer.map((der) => parseDerExact(der)),
    ),
    set([signerInfo]),
  ]);

  const contentInfo = sequence([
    oid(OID.signedData),
    asn1.create(Class.CONTEXT_SPECIFIC, 0, true, [signedData]),
  ]);
  return fromBinary(asn1.toDer(contentInfo).getBytes());
}
