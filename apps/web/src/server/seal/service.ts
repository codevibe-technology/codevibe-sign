import { createHash, timingSafeEqual } from 'node:crypto';
import {
  SEAL_SERVICE_ALGORITHM,
  SEALED_FOR_MAX,
  type RateLimiter,
  type SealServiceCertificates,
  type SealServiceErrorCode,
  type SealSignResponse,
  type ServiceSeal,
} from '@codevibe_technology/sign-server';
import type { Plan } from '@/lib/plans';
import {
  nameProblem,
  normalName,
  sentNameProblem,
  type SealVerificationStatus,
} from '@/lib/seal-service';

/**
 * The Codevibe seal service: `POST /v1/seal/sign`, `GET /v1/seal/certificates` and the seal
 * log behind the verify page. This file is the whole decision: who may have a seal, what it
 * costs, and what each refusal says. It knows nothing about HTTP frameworks or SQL; the
 * routes hand it a request and `SealStore` keeps its records.
 *
 * No document, file name or content ever reaches it: a request carries the SHA-256 message
 * digest of the document and nothing else to sign. The service builds the signed attributes
 * of the seal itself (content type, that digest, its own clock, its certificate) and signs
 * those, so its key never signs bytes a caller chose. The log holds the document digest, the
 * account, who it was sealed for and when.
 *
 * Who a seal is for is not the caller's to say. It is the verified organisation of the
 * account, always. An internal account, a Codevibe platform that seals for its own
 * customers, may also name the customer; the log keeps that name beside the verified one,
 * as the platform's word.
 */

/** An API key as the service needs it. `keyHash` is the stored SHA-256 of the key, hex. */
export interface SealKey {
  id: string;
  accountId: string;
  scopes: readonly string[];
  keyHash: string;
}

export interface SealAccount {
  /** Null when the account never asked for verification. */
  status: SealVerificationStatus | null;
  /** Verified, unlimited and never billed: Codevibe's own products. */
  internal: boolean;
  /** The verified name. Every seal of the account is attributed to it. */
  organisationName: string | null;
  plan: Plan;
  /** Seal credits that can be spent now. */
  credits: number;
}

export interface SealLogEntry {
  sealId: string;
  accountId: string;
  requestId: string;
  /** The document's message digest, hex. Null on a seal logged before the service kept it. */
  digest: string | null;
  /** The verified organisation of the account that asked. */
  sealedFor: string;
  /**
   * The customer an internal account named for the seal: its word, not verified. Kept for
   * Codevibe's own records only; no public answer carries it.
   */
  namedCustomer: string | null;
  certificateSha256: string;
  /** The signed attributes the service built, DER as base64. Null on a seal logged before. */
  signedAttributes: string | null;
  /** The signature value, base64. It is in the sealed file too; it is not a secret. */
  signature: string;
  loggedAt: Date;
}

export interface NewSeal extends Omit<SealLogEntry, 'loggedAt'> {
  digest: string;
  signedAttributes: string;
  /** SHA-256 of the signed attributes, hex: what the verify page finds the seal by. */
  signedDigest: string;
  apiKeyId: string;
  /** Take one credit with this seal; false for an internal account or an included plan. */
  charge: boolean;
}

/** Where the service keeps its records. Every method is safe to call from several processes. */
export interface SealStore {
  /** The live key with this SHA-256 (hex), or null. */
  findKey(keyHash: string, now: Date): Promise<SealKey | null>;
  account(accountId: string): Promise<SealAccount>;
  /** The seal already logged for this account and request id, if any. */
  findRequest(accountId: string, requestId: string): Promise<SealLogEntry | null>;
  /**
   * Writes the seal to the log and, with `charge`, takes one credit, in one transaction.
   * `exists`: this request id was logged meanwhile; nothing was written or charged.
   * `no_credits`: the account has none left; nothing was written.
   * `busy`: the same signed attributes are logged already, for another request that sealed
   * the same digest in the same second; nothing was written or charged.
   */
  record(
    seal: NewSeal,
    now: Date,
  ): Promise<
    | { outcome: 'recorded'; entry: SealLogEntry }
    | { outcome: 'exists'; entry: SealLogEntry }
    | { outcome: 'no_credits' }
    | { outcome: 'busy' }
  >;
  /**
   * The seal whose signed attributes have this SHA-256, for the public verify page. Found by
   * the attributes, not by the document digest, so asking for a seal over the digest of
   * somebody else's file never puts a name on that file. There is at most one: the log
   * takes each set of signed attributes once.
   */
  /**
   * The seal logged for these signed attributes, with the name it was logged under and the
   * verified name the account has now. That name is given only while the verification is
   * approved: a name still waiting for review, rejected or suspended is nobody's verified name.
   */
  findBySignedDigest(
    signedDigest: string,
  ): Promise<(ServiceSeal & { verifiedName: string | null }) | null>;
}

/** The seal key, wherever it is. It never leaves this object. */
export interface SealKeyHolder {
  /** The certificate chain as PEM, seal certificate first, and that certificate's SHA-256. */
  certificate(): Promise<{ chain: string[]; sha256: string }>;
  /** Certificates the service sealed with before. */
  previous(): Promise<SealServiceCertificates['previous']>;
  /**
   * Builds the signed attributes of a seal over this document digest (content type, the
   * digest, `signingTime`, the current certificate) and signs them. There is no way to have
   * the key sign anything else.
   */
  sealDocumentDigest(
    documentDigest: Uint8Array,
    signingTime: Date,
  ): Promise<{ signedAttributes: Uint8Array; signature: Uint8Array }>;
}

export interface SealLimits {
  /** Seals one API key may ask for in a minute. */
  perKeyPerMinute: number;
  /** Requests to the sign route from one address in a minute, whatever key they carry. */
  perAddressPerMinute: number;
  /** Requests from callers whose address is not known, together, in a minute. */
  sharedPerMinute: number;
  /** Requests with a missing or wrong key from one address in ten minutes. */
  badKeysPer10Minutes: number;
  /** Largest request body, in bytes. */
  maxBodyBytes: number;
}

export const DEFAULT_SEAL_LIMITS: SealLimits = {
  perKeyPerMinute: 120,
  perAddressPerMinute: 300,
  sharedPerMinute: 600,
  badKeysPer10Minutes: 20,
  maxBodyBytes: 2048,
};

export interface SealServiceDeps {
  store: SealStore;
  /** Throws when the seal key cannot be used; the caller is then told to try again later. */
  keyHolder: () => SealKeyHolder;
  limiter: RateLimiter;
  now: () => Date;
  newSealId: () => string;
  /** Plans whose accounts seal without credits. */
  includedPlans: () => readonly Plan[];
  limits?: Partial<SealLimits>;
  /** Where an account owner manages verification and credits, named in refusals. */
  settingsUrl?: string;
  /** Receives one line per refusal worth a look and per failure. Never a key or a digest. */
  log?: (message: string, meta: Record<string, string | number | null>) => void;
  /** Waits this many milliseconds. Default: a timer. Tests pass their own. */
  wait?: (ms: number) => Promise<void>;
}

export interface SealHttpRequest {
  /** The `Authorization` header, as sent. */
  authorization: string | null;
  /** The caller's address as the trusted proxy reports it; null when unknown. */
  address: string | null;
  contentType: string | null;
  /** The raw body; null when it was larger than `maxBodyBytes`. */
  body: string | null;
}

export interface SealErrorBody {
  error: SealServiceErrorCode;
  message: string;
}

export interface SealHttpResponse<T> {
  status: number;
  headers: Record<string, string>;
  body: T | SealErrorBody;
}

const HEX_64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEYS = new Set(['documentDigest', 'algorithm', 'requestId', 'sealedFor']);
const MINUTE = 60_000;
/** Tries at sealing a digest that others seal in the same second, a second apart. */
const SAME_SECOND_TRIES = 3;

const STATUS: Record<SealServiceErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  payment_required: 402,
  not_verified: 403,
  scope_missing: 403,
  suspended: 403,
  replay: 409,
  rate_limited: 429,
  seal_unavailable: 503,
};

class Refusal extends Error {
  constructor(
    readonly code: SealServiceErrorCode,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

interface ParsedRequest {
  digest: string;
  requestId: string;
  sealedFor: string | null;
}

/** The body of a sign request, or the first thing wrong with it in words. */
export function parseSealRequest(contentType: string | null, body: string | null): ParsedRequest {
  const bad = (message: string) => new Refusal('bad_request', message);
  if (body === null) throw bad('The request body is too large. Send only the digest to seal.');
  if (!(contentType ?? '').toLowerCase().startsWith('application/json')) {
    throw bad('Send the request as JSON with Content-Type: application/json.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw bad('The request body is not valid JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw bad('Send a JSON object with documentDigest, algorithm and requestId.');
  }
  const input = parsed as Record<string, unknown>;
  const unknown = Object.keys(input).find((key) => !KEYS.has(key));
  if (unknown !== undefined) {
    throw bad(
      unknown === 'digest'
        ? '"digest" is no longer accepted. Send documentDigest: the SHA-256 of the document bytes the seal covers. The service builds and returns the signed attributes itself; update the client.'
        : `"${unknown.slice(0, 40)}" is not part of this request. Send only documentDigest, algorithm, requestId and sealedFor.`,
    );
  }
  if (typeof input.documentDigest !== 'string' || !HEX_64.test(input.documentDigest)) {
    throw bad(
      'documentDigest must be the SHA-256 of the document bytes the seal covers, as 64 lowercase hexadecimal characters.',
    );
  }
  if (input.algorithm !== SEAL_SERVICE_ALGORITHM) {
    throw bad(`algorithm must be ${SEAL_SERVICE_ALGORITHM}.`);
  }
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) {
    throw bad('requestId must be a UUID in lowercase, a new one for each seal.');
  }
  let sealedFor: string | null = null;
  if (input.sealedFor !== undefined) {
    if (typeof input.sealedFor !== 'string') {
      throw bad(
        'sealedFor must be text. Leave it out to seal for the verified organisation of this account.',
      );
    }
    // Kept in one form (NFKC), so a name is stored and compared the same way everywhere.
    const clean = normalName(input.sealedFor);
    if (clean.length > SEALED_FOR_MAX) {
      throw bad(`sealedFor must be ${SEALED_FOR_MAX} characters or fewer.`);
    }
    // Control characters, format characters such as direction overrides and zero-width
    // marks, letters that draw nothing, letters of other alphabets: they can make a name
    // read as something else. Checked as it was sent, before it is cleaned.
    const problem = sentNameProblem(input.sealedFor);
    if (problem) throw bad(`sealedFor cannot be used as it is. ${problem}`);
    sealedFor = clean === '' ? null : clean;
  }
  return { digest: input.documentDigest, requestId: input.requestId, sealedFor };
}

const sha256 = (value: string) => createHash('sha256').update(value).digest();

/** Two names are the same organisation name when only case, width or spacing differ. */
const sameName = (a: string, b: string) =>
  a.normalize('NFKC').toLowerCase() === b.normalize('NFKC').toLowerCase();

export function createSealService(deps: SealServiceDeps) {
  const limits = { ...DEFAULT_SEAL_LIMITS, ...deps.limits };
  const where = deps.settingsUrl
    ? `Settings, Seal service (${deps.settingsUrl})`
    : 'Settings, Seal service';
  const log = deps.log ?? (() => undefined);
  const wait =
    deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function limit(key: string, max: number, windowMs: number): Promise<void> {
    const result = await deps.limiter.hit(`seal:${key}`, max, windowMs, deps.now());
    if (!result.allowed) {
      throw new Refusal(
        'rate_limited',
        'Too many seal requests. Wait for the time in Retry-After, then send the same request again.',
        Math.max(1, Math.ceil(result.retryAfterMs / 1000)),
      );
    }
  }

  /**
   * The key behind `Authorization: Bearer`. The presented key is hashed, the row is found by
   * that hash, and the two hashes are then compared in constant time, so neither the lookup
   * nor the comparison tells a caller how much of a key was right.
   */
  async function authenticate(request: SealHttpRequest): Promise<SealKey> {
    const presented = /^Bearer\s+(\S+)\s*$/i.exec(request.authorization ?? '')?.[1];
    const digest = sha256(presented ?? '');
    const found = presented ? await deps.store.findKey(digest.toString('hex'), deps.now()) : null;
    const stored = Buffer.from(found?.keyHash ?? '', 'hex');
    const matches = stored.length === digest.length && timingSafeEqual(stored, digest);
    if (!found || !matches) {
      // Counted only when wrong, so a caller with a good key is never slowed by it.
      await limit(`bad:${request.address ?? 'unknown'}`, limits.badKeysPer10Minutes, 10 * MINUTE);
      throw new Refusal(
        'unauthorized',
        presented
          ? 'The API key is not valid or was revoked. Create a key with the seal scope in Settings, API keys.'
          : 'Send a Codevibe Sign API key with the seal scope as Authorization: Bearer <key>.',
      );
    }
    return found;
  }

  function entitled(account: SealAccount): { charge: boolean } {
    if (account.internal) return { charge: false };
    if (account.status === 'suspended') {
      throw new Refusal(
        'suspended',
        'Sealing is suspended for this account. Write to hello@codevibe.in to have it looked at.',
      );
    }
    if (account.status !== 'approved') {
      throw new Refusal(
        'not_verified',
        account.status === 'pending'
          ? 'The business verification of this account is still being reviewed. Sealing starts once it is approved.'
          : account.status === 'rejected'
            ? `The business verification of this account was not approved. Correct the details in ${where} and send it again.`
            : `This account has not been verified yet. Send the organisation details in ${where} and wait for approval.`,
      );
    }
    if (deps.includedPlans().includes(account.plan)) return { charge: false };
    if (account.credits < 1) throw noCredits();
    return { charge: true };
  }

  const noCredits = () =>
    new Refusal(
      'payment_required',
      `This account has no seal credits left. Buy seal credits in ${where}, then send the same request again.`,
    );

  /**
   * Who the seal is for. Always the verified organisation of the account; the request can
   * only repeat that name. An internal account may name the customer it seals for; the seal
   * is still for the account, and the customer's name is only kept in the log beside it.
   */
  function attribution(
    account: SealAccount,
    asked: string | null,
  ): { sealedFor: string; namedCustomer: string | null } {
    const verified = account.organisationName ? normalName(account.organisationName) : '';
    if (!verified) {
      throw new Refusal(
        'not_verified',
        `This account has no verified organisation name to seal for. Send the organisation details in ${where} and wait for approval.`,
      );
    }
    // A name stored before names were checked for invisible characters is checked here, so
    // it is never printed on the verify page as it is.
    const problem = nameProblem(verified);
    if (problem) {
      throw new Refusal(
        'not_verified',
        `The verified organisation name of this account cannot be printed as it is. ${problem} Write to hello@codevibe.in to have the name corrected.`,
      );
    }
    if (asked === null || sameName(asked, verified)) {
      return { sealedFor: verified, namedCustomer: null };
    }
    if (!account.internal) {
      throw new Refusal(
        'bad_request',
        `sealedFor must be the verified organisation of this account, "${verified}", or be left out. Every seal is made for that organisation. To seal under another name, change the organisation details in ${where} and have them verified again.`,
      );
    }
    return { sealedFor: verified, namedCustomer: asked };
  }

  async function answer(entry: SealLogEntry, holder: SealKeyHolder): Promise<SealSignResponse> {
    if (entry.digest === null || entry.signedAttributes === null) {
      // Logged before the service built the signed attributes itself: it cannot be answered
      // in the form clients now embed.
      throw new Refusal(
        'replay',
        'This requestId belongs to a seal made before the service changed how it signs. Use a new requestId for each seal.',
      );
    }
    const current = await holder.certificate();
    let chain = current.chain;
    if (entry.certificateSha256 !== current.sha256) {
      // A seal made before the certificate was changed, asked for again.
      const earlier = (await holder.previous()).find((c) => c.sha256 === entry.certificateSha256);
      if (!earlier) {
        throw new Refusal(
          'seal_unavailable',
          'This seal was made with a certificate that is no longer published. Ask for a new seal with a new requestId.',
        );
      }
      chain = [earlier.pem];
    }
    return {
      requestId: entry.requestId,
      sealId: entry.sealId,
      algorithm: SEAL_SERVICE_ALGORITHM,
      documentDigest: entry.digest,
      signedAttributes: entry.signedAttributes,
      signature: entry.signature,
      certificateChain: chain,
      certificateSha256: entry.certificateSha256,
      loggedAt: entry.loggedAt.toISOString(),
    };
  }

  function holderOrRefuse(): SealKeyHolder {
    try {
      return deps.keyHolder();
    } catch (err) {
      log('seal key unavailable', { error: err instanceof Error ? err.message : String(err) });
      throw unavailable();
    }
  }

  const unavailable = () =>
    new Refusal(
      'seal_unavailable',
      'The seal cannot be made right now. Keep the document as "seal pending" and send the same request again in a few minutes.',
      60,
    );

  function same(entry: SealLogEntry, digest: string): SealLogEntry {
    if (entry.digest === null || entry.signedAttributes === null) {
      // Logged before the service built the signed attributes itself: there is no document
      // digest to compare with, and no answer in the form clients now embed.
      throw new Refusal(
        'replay',
        'This requestId belongs to a seal made before the service changed how it signs. Use a new requestId for each seal.',
      );
    }
    if (entry.digest !== digest) {
      throw new Refusal(
        'replay',
        'This requestId was already used for another digest. Use a new requestId for each seal.',
      );
    }
    return entry;
  }

  async function seal(request: SealHttpRequest): Promise<SealSignResponse> {
    await limit(
      request.address ? `ip:${request.address}` : 'shared',
      request.address ? limits.perAddressPerMinute : limits.sharedPerMinute,
      MINUTE,
    );
    const key = await authenticate(request);
    await limit(`key:${key.id}`, limits.perKeyPerMinute, MINUTE);
    if (!key.scopes.includes('seal')) {
      throw new Refusal(
        'scope_missing',
        'This API key has no seal scope. Create a key with the seal scope in Settings, API keys.',
      );
    }
    const input = parseSealRequest(request.contentType, request.body);

    // A request already answered is answered the same way again, whatever changed since:
    // credits, plan or verification. It was paid for when it was made.
    const before = await deps.store.findRequest(key.accountId, input.requestId);
    if (before) return answer(same(before, input.digest), holderOrRefuse());

    const account = await deps.store.account(key.accountId);
    const { charge } = entitled(account);
    const { sealedFor, namedCustomer } = attribution(account, input.sealedFor);
    const holder = holderOrRefuse();
    const sealId = deps.newSealId();
    for (let attempt = 1; ; attempt += 1) {
      let signature: string;
      let signedAttributes: string;
      let signedDigest: string;
      let certificateSha256: string;
      const now = deps.now();
      try {
        certificateSha256 = (await holder.certificate()).sha256;
        // The signing time is this server's clock. The caller cannot choose it, or anything
        // else in what is signed but the document digest.
        const sealed = await holder.sealDocumentDigest(Buffer.from(input.digest, 'hex'), now);
        signedAttributes = Buffer.from(sealed.signedAttributes).toString('base64');
        signedDigest = createHash('sha256').update(sealed.signedAttributes).digest('hex');
        signature = Buffer.from(sealed.signature).toString('base64');
      } catch (err) {
        log('seal signing failed', { error: err instanceof Error ? err.message : String(err) });
        throw unavailable();
      }
      // The signature exists only in memory until the seal is logged and paid for; a request
      // that loses here gets nothing.
      const result = await deps.store.record(
        {
          sealId,
          accountId: key.accountId,
          apiKeyId: key.id,
          requestId: input.requestId,
          digest: input.digest,
          sealedFor,
          namedCustomer,
          certificateSha256,
          signedAttributes,
          signedDigest,
          signature,
          charge,
        },
        now,
      );
      if (result.outcome === 'no_credits') throw noCredits();
      if (result.outcome === 'busy') {
        // Another request sealed the same digest in this very second, so the attributes are
        // the same bytes, and the log keeps one line per set of attributes. The next second
        // gives this request attributes of its own, so it waits for it here: a caller is
        // not turned away because somebody else sealed the same digest.
        if (attempt >= SAME_SECOND_TRIES) {
          throw new Refusal(
            'seal_unavailable',
            'The same document digest is being sealed under other requests right now. Send the same request again in a few seconds.',
            2,
          );
        }
        await wait(1000 - (now.getTime() % 1000) + 5);
        continue;
      }
      return answer(
        result.outcome === 'exists' ? same(result.entry, input.digest) : result.entry,
        holder,
      );
    }
  }

  return {
    /** `POST /v1/seal/sign`. */
    async sign(request: SealHttpRequest): Promise<SealHttpResponse<SealSignResponse>> {
      const headers = { 'cache-control': 'no-store' };
      try {
        return { status: 200, headers, body: await seal(request) };
      } catch (err) {
        if (err instanceof Refusal) {
          return {
            status: STATUS[err.code],
            headers: {
              ...headers,
              ...(err.retryAfterSeconds ? { 'retry-after': String(err.retryAfterSeconds) } : {}),
            },
            body: { error: err.code, message: err.message },
          };
        }
        log('seal request failed', { error: err instanceof Error ? err.message : String(err) });
        const { code, message } = unavailable();
        return {
          status: 503,
          headers: { ...headers, 'retry-after': '60' },
          body: { error: code, message },
        };
      }
    },

    /** `GET /v1/seal/certificates`: public, the same for everyone, safe to cache briefly. */
    async certificates(): Promise<SealHttpResponse<SealServiceCertificates>> {
      try {
        const holder = deps.keyHolder();
        const [current, previous] = await Promise.all([holder.certificate(), holder.previous()]);
        return {
          status: 200,
          headers: { 'cache-control': 'public, max-age=300' },
          body: { current: { pem: current.chain.join('\n'), sha256: current.sha256 }, previous },
        };
      } catch (err) {
        log('seal certificate unavailable', {
          error: err instanceof Error ? err.message : String(err),
        });
        const { code, message } = unavailable();
        return {
          status: 503,
          headers: { 'cache-control': 'no-store', 'retry-after': '60' },
          body: { error: code, message },
        };
      }
    },

    /**
     * The seal log entry for the SHA-256 of a seal's signed attributes; what the verify page
     * shows for a file it was given, once that file's seal has checked out.
     */
    async lookup(signedDigest: string): Promise<ServiceSeal | null> {
      if (!HEX_64.test(signedDigest)) return null;
      const found = await deps.store.findBySignedDigest(signedDigest);
      if (!found) return null;
      // A line logged before names were checked may hold a name that cannot be printed as
      // it is. The page then shows the approved verified name the account has now, and
      // nothing at all if there is none or it cannot be printed either.
      const sealedFor = [found.sealedFor, found.verifiedName]
        .map((name) => (name ? normalName(name) : ''))
        .find((name) => name !== '' && nameProblem(name) === null);
      if (!sealedFor) return null;
      return { sealId: found.sealId, sealedFor, sealedAt: found.sealedAt };
    },
  };
}

export type SealService = ReturnType<typeof createSealService>;
