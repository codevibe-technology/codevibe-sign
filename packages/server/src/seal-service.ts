import { createHash, X509Certificate } from 'node:crypto';
import { SignError } from '@codevibe_technology/sign-core';
import type { SealProvider } from './engine';
import type { ExternalSealer, SealerDetails } from './options';

/**
 * The Codevibe seal service: Codevibe Sign's own seal key, used over HTTPS by a server that
 * does not hold it. The server sends only the SHA-256 message digest of the document, so no
 * document ever leaves it. The service builds the signed attributes of the seal itself
 * (content type, that digest, its own signing time and its certificate), signs them and
 * returns both; it never signs bytes a caller built. This file holds the wire format both
 * sides share and the client a self-hosted server seals through.
 */

/** Where the service is, without `/v1/...`. */
export const CODEVIBE_SEAL_URL = 'https://sign.codevibe.in/api';
/** The one signature algorithm the service makes. */
export const SEAL_SERVICE_ALGORITHM = 'RSASSA-PKCS1-v1_5-SHA256';
/** Longest `sealedFor` the service takes. */
export const SEALED_FOR_MAX = 200;

/** `error` in every refusal of the service. */
export type SealServiceErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'payment_required'
  | 'not_verified'
  | 'scope_missing'
  | 'suspended'
  | 'replay'
  | 'rate_limited'
  | 'seal_unavailable';

/** Body of `POST /v1/seal/sign`. Unknown keys are refused. */
export interface SealSignRequest {
  /**
   * SHA-256 of the document bytes the seal covers (the PDF's ByteRange content), which becomes
   * the CMS message digest: 64 lowercase hex characters. Not a digest of signed attributes.
   */
  documentDigest: string;
  algorithm: typeof SEAL_SERVICE_ALGORITHM;
  /** A UUID. The same id with the same digest answers the same seal again, charged once. */
  requestId: string;
  /**
   * Leave it out: the seal is for the verified organisation of the account. An account may
   * send its own verified name; any other name is refused. Only Codevibe's own platform
   * accounts may name the customer they seal for, and the verify page then names both.
   */
  sealedFor?: string;
}

export interface SealSignResponse {
  requestId: string;
  sealId: string;
  algorithm: typeof SEAL_SERVICE_ALGORITHM;
  /** The digest the request sent, as it stands in the signed attributes. */
  documentDigest: string;
  /**
   * The CMS signed attributes the service built and signed, as the DER of their
   * `SET OF Attribute`, base64: content type `id-data`, the message digest, the signing time
   * by the service's clock and signing-certificate-v2. Embed them unchanged.
   */
  signedAttributes: string;
  /** The raw signature value over `signedAttributes`, base64. */
  signature: string;
  /** The seal certificate first, then the certificates that issued it, as PEM. */
  certificateChain: string[];
  /** SHA-256 of the seal certificate (DER), lowercase hex. */
  certificateSha256: string;
  loggedAt: string;
}

export interface SealServiceCertificates {
  /** `pem` holds the seal certificate first, then its issuing certificates when it has any. */
  current: { pem: string; sha256: string };
  /** Certificates the service sealed with before; files sealed then still verify. */
  previous: { pem: string; sha256: string; until: string }[];
}

/**
 * The service did not make the seal: it could not be reached, or it refused. Nothing is
 * wrong with the document, so a seal job that fails this way is kept and tried again, at
 * least once an hour, until the service answers. `code` is the service's own code, or
 * `unreachable`.
 */
export class SealServiceError extends Error {
  readonly code: SealServiceErrorCode | 'unreachable' | 'invalid_response';
  /** HTTP status of the refusal; null when there was no answer. */
  readonly status: number | null;
  constructor(code: SealServiceError['code'], message: string, status: number | null = null) {
    super(message);
    this.name = 'SealServiceError';
    this.code = code;
    this.status = status;
  }
}

export interface CodevibeSealOptions extends SealerDetails {
  /**
   * A Codevibe Sign API key with the `seal` scope, from an account whose business
   * verification is approved. Sent only to `serviceUrl`, never logged.
   */
  apiKey: string;
  /** Base URL of the service. Default `https://sign.codevibe.in/api`. Must be https. */
  serviceUrl?: string;
  /**
   * Leave it out: documents are sealed for the verified organisation of the account, and
   * the public verify page names it. The service refuses any other name. Only Codevibe's own
   * platform accounts may name the customer they seal for. Up to 200 characters.
   */
  sealedFor?: string;
  /**
   * The seal certificate first, then its issuers, as PEM or DER, to start without asking
   * the service for them. Without it `codevibeSealer` reads them from the service once.
   */
  certificates?: (string | Uint8Array)[];
  /**
   * Certificates the service sealed with before, as PEM or DER, beside pinned
   * `certificates`: files sealed with them still verify on this server. Without pinned
   * `certificates` the service's own list of earlier certificates is used as well.
   */
  previousCertificates?: (string | Uint8Array)[];
  /** How long one request may take. Default 15 seconds. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const MAX_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const HEX_64 = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** The service address, checked: https (http only for this machine), no credentials in it. */
export function sealServiceBase(raw: string | undefined): string {
  const value = (raw ?? CODEVIBE_SEAL_URL).trim().replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('The seal service URL must be an absolute URL');
  }
  const local = LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('The seal service URL must use https');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('The seal service URL must not carry credentials, a query or a fragment');
  }
  return value;
}

function checkedKey(apiKey: unknown): string {
  if (typeof apiKey !== 'string' || apiKey.trim().length < 16 || /\s/.test(apiKey.trim())) {
    throw new Error('The seal service needs an API key with the seal scope');
  }
  return apiKey.trim();
}

function checkedSealedFor(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean === '') return undefined;
  if (clean.length > SEALED_FOR_MAX) {
    throw new Error(`sealedFor must be ${SEALED_FOR_MAX} characters or fewer`);
  }
  return clean;
}

/**
 * A request id made from the document digest, so the same seal asked for again (a retry after a lost
 * answer, a restart) is the same request to the service and is charged once.
 */
export function sealRequestId(digest: string): string {
  const bytes = createHash('sha256').update(`codevibe-seal-request:${digest}`).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const fingerprint = (der: Uint8Array) => createHash('sha256').update(der).digest('hex');

function derOf(value: string | Uint8Array): Uint8Array {
  try {
    return new Uint8Array(new X509Certificate(value).raw);
  } catch {
    throw new SealServiceError(
      'invalid_response',
      'The seal certificate could not be read as a certificate',
    );
  }
}

/** Every certificate of a PEM bundle, in order, as DER. */
function pemBundle(pem: string): Uint8Array[] {
  const blocks = pem.match(PEM_BLOCK) ?? [];
  if (blocks.length === 0) {
    throw new SealServiceError('invalid_response', 'The seal service sent no certificate');
  }
  return blocks.map(derOf);
}

interface Transport {
  base: string;
  apiKey: string;
  timeoutMs: number;
  fetch: typeof fetch;
}

/**
 * One request to the service. Redirects are refused, so the key is only ever sent to the
 * configured host, and the answer is read up to a fixed size.
 */
async function request(
  transport: Transport,
  path: string,
  init: { method: 'GET' | 'POST'; body?: string; authorized: boolean },
): Promise<{ status: number; json: unknown }> {
  let response: Response;
  let text: string;
  try {
    response = await transport.fetch(`${transport.base}${path}`, {
      method: init.method,
      redirect: 'error',
      signal: AbortSignal.timeout(transport.timeoutMs),
      headers: {
        accept: 'application/json',
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(init.authorized ? { authorization: `Bearer ${transport.apiKey}` } : {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_RESPONSE_BYTES) {
      throw new SealServiceError('invalid_response', 'The seal service answered with too much');
    }
    text = Buffer.from(bytes).toString('utf8');
  } catch (error) {
    if (error instanceof SealServiceError) throw error;
    // The cause can name the address but never the key, which is only in a header.
    throw new SealServiceError(
      'unreachable',
      'The Codevibe seal service could not be reached. The seal is pending and will be tried again.',
    );
  }
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Left null: a proxy's error page, for example.
  }
  return { status: response.status, json };
}

const CODES = new Set<string>([
  'bad_request',
  'unauthorized',
  'payment_required',
  'not_verified',
  'scope_missing',
  'suspended',
  'replay',
  'rate_limited',
  'seal_unavailable',
]);

function refusal(status: number, json: unknown): SealServiceError {
  const body = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>;
  const code = typeof body.error === 'string' && CODES.has(body.error) ? body.error : null;
  const said = typeof body.message === 'string' ? body.message.slice(0, 300) : null;
  if (!code) {
    return new SealServiceError(
      status >= 500 ? 'seal_unavailable' : 'invalid_response',
      `The Codevibe seal service answered ${status}. The seal is pending and will be tried again.`,
      status,
    );
  }
  return new SealServiceError(
    code as SealServiceErrorCode,
    `The Codevibe seal service refused (${code}): ${said ?? 'no reason given'} The seal is pending and will be tried again.`,
    status,
  );
}

/** Reads `GET /v1/seal/certificates`: the certificate the service seals with, and earlier ones. */
export async function fetchSealCertificates(
  options: Pick<CodevibeSealOptions, 'serviceUrl' | 'timeoutMs' | 'fetch'> = {},
): Promise<SealServiceCertificates> {
  const transport: Transport = {
    base: sealServiceBase(options.serviceUrl),
    apiKey: '',
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    fetch: options.fetch ?? fetch,
  };
  const { status, json } = await request(transport, '/v1/seal/certificates', {
    method: 'GET',
    authorized: false,
  });
  if (status !== 200) throw refusal(status, json);
  const body = json as Partial<SealServiceCertificates> | null;
  const current = body?.current;
  if (!current || typeof current.pem !== 'string' || typeof current.sha256 !== 'string') {
    throw new SealServiceError('invalid_response', 'The seal service sent no certificate');
  }
  if (fingerprint(pemBundle(current.pem)[0]!) !== current.sha256.toLowerCase()) {
    throw new SealServiceError(
      'invalid_response',
      'The seal certificate does not match the fingerprint the service gave for it',
    );
  }
  const previous = (Array.isArray(body?.previous) ? body.previous : []).filter(
    (entry): entry is SealServiceCertificates['previous'][number] =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof entry.pem === 'string' &&
      typeof entry.sha256 === 'string' &&
      HEX_64.test(entry.sha256.toLowerCase()),
  );
  return {
    current: { pem: current.pem, sha256: current.sha256.toLowerCase() },
    previous: previous.map((entry) => ({ ...entry, sha256: entry.sha256.toLowerCase() })),
  };
}

/**
 * A `SealProvider` that asks the Codevibe seal service for each signature. `certificates`
 * is the chain the server embeds; a signature the service makes with any other certificate
 * is refused here, before it can reach a file.
 */
export function codevibeSealSigner(
  options: CodevibeSealOptions & { certificates: (string | Uint8Array)[] },
): SealProvider {
  const transport: Transport = {
    base: sealServiceBase(options.serviceUrl),
    apiKey: checkedKey(options.apiKey),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    fetch: options.fetch ?? fetch,
  };
  const sealedFor = checkedSealedFor(options.sealedFor);
  if (!Array.isArray(options.certificates) || options.certificates.length === 0) {
    throw new Error('codevibeSealSigner needs the seal certificate of the service');
  }
  const chain = options.certificates.map(derOf);
  const expected = fingerprint(chain[0]!);

  return {
    kind: 'codevibe-seal',
    certificateChain: async () => chain,
    async sign() {
      // The service signs only attributes it built itself. Nothing built here is ever sent
      // to be signed, so there is no request this could make.
      throw new SignError(
        'SEAL_FAILED',
        'The Codevibe seal service signs a document digest, not bytes built here. Seal with seal() or countersign() of sign-pdf 0.5 or later.',
        { option: 'signer', provider: 'codevibe-seal', reason: 'signer_needs_document_digest' },
      );
    },
    async signDocumentDigest(sha256) {
      const documentDigest = Buffer.from(sha256).toString('hex');
      if (!HEX_64.test(documentDigest)) {
        throw new SignError('VALIDATION', 'A SHA-256 digest is 32 bytes.', { field: 'sha256' });
      }
      const requestId = sealRequestId(documentDigest);
      const body: SealSignRequest = {
        documentDigest,
        algorithm: SEAL_SERVICE_ALGORITHM,
        requestId,
        ...(sealedFor ? { sealedFor } : {}),
      };
      const { status, json } = await request(transport, '/v1/seal/sign', {
        method: 'POST',
        body: JSON.stringify(body),
        authorized: true,
      });
      if (status !== 200) throw refusal(status, json);
      const answer = json as Partial<SealSignResponse> | null;
      if (
        !answer ||
        answer.requestId !== requestId ||
        answer.algorithm !== SEAL_SERVICE_ALGORITHM ||
        answer.documentDigest !== documentDigest ||
        typeof answer.signature !== 'string' ||
        !BASE64.test(answer.signature) ||
        typeof answer.signedAttributes !== 'string' ||
        !BASE64.test(answer.signedAttributes) ||
        typeof answer.certificateSha256 !== 'string'
      ) {
        throw new SealServiceError(
          'invalid_response',
          'The Codevibe seal service sent an answer that is not a seal. The seal is pending and will be tried again.',
          status,
        );
      }
      if (answer.certificateSha256.toLowerCase() !== expected) {
        throw new SealServiceError(
          'invalid_response',
          'The Codevibe seal service now seals with another certificate than the one this server started with. Restart the server to read the new one; the seal is pending until then.',
          status,
        );
      }
      // `seal()` checks these attributes against the document and the pinned certificate, and
      // the signature against that certificate, before anything is written.
      return {
        signedAttributes: new Uint8Array(Buffer.from(answer.signedAttributes, 'base64')),
        signature: new Uint8Array(Buffer.from(answer.signature, 'base64')),
      };
    },
  };
}

/**
 * Seals through the Codevibe seal service instead of a certificate of your own: pass what it
 * returns as `sealer`. It reads the service's certificate once (unless `certificates` is
 * given), so call it at start-up; it throws `SealServiceError` when the service cannot be
 * reached then.
 *
 * ```ts
 * const sealer = await codevibeSealer({ apiKey: process.env.CODEVIBE_SEAL_API_KEY! });
 * const server = createSignServer({ sealer, ...rest });
 * ```
 *
 * While the service is unreachable, or refuses (no credits, verification not approved), a
 * completed envelope stays "seal pending": its seal job is kept and tried again, at least
 * once an hour. No other key is ever used in its place.
 */
export async function codevibeSealer(options: CodevibeSealOptions): Promise<ExternalSealer> {
  checkedKey(options.apiKey);
  sealServiceBase(options.serviceUrl);
  const {
    apiKey,
    serviceUrl,
    sealedFor,
    certificates: pinned,
    previousCertificates,
    timeoutMs,
    fetch: fetchWith,
    ...details
  } = options;
  let certificates = pinned;
  let earlier: string[] = (previousCertificates ?? []).map((entry) => fingerprint(derOf(entry)));
  if (!certificates || certificates.length === 0) {
    const published = await fetchSealCertificates({
      ...(serviceUrl !== undefined ? { serviceUrl } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(fetchWith ? { fetch: fetchWith } : {}),
    });
    certificates = pemBundle(published.current.pem);
    earlier = [...earlier, ...published.previous.map((entry) => entry.sha256)];
  }
  const signer = codevibeSealSigner({
    apiKey,
    certificates,
    ...(serviceUrl !== undefined ? { serviceUrl } : {}),
    ...(sealedFor !== undefined ? { sealedFor } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(fetchWith ? { fetch: fetchWith } : {}),
  });
  const trusted = [...(details.trust?.fingerprints ?? []), ...earlier];
  return {
    ...details,
    ...(trusted.length > 0 ? { trust: { ...details.trust, fingerprints: trusted } } : {}),
    signer,
    certificates,
  };
}
