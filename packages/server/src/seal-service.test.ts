import { createHash, X509Certificate } from 'node:crypto';
import { createDevSeal, p12Signer, verify, type DevSeal } from '@codevibe_technology/sign-pdf';
import { beforeAll, describe, expect, it } from 'vitest';
import { defaultPdfEngine } from './engine';
import { configFromEnv } from './env';
import { standaloneSealer } from './node';
import type { SignServerOptions } from './options';
import { RETRY_DELAYS_MS, SIGNER_RETRY_MS } from './runtime/jobs';
import {
  CODEVIBE_SEAL_URL,
  codevibeSealer,
  codevibeSealSigner,
  fetchSealCertificates,
  sealRequestId,
  sealServiceBase,
  SealServiceError,
  SEAL_SERVICE_ALGORITHM,
} from './seal-service';
import { harness, PNG } from './testing/harness';
import { makePdf } from './testing/real-pdf';

const API_KEY = 'cvs_test-seal-key-0123456789abcdefghijklmnopq';
const SERVICE = 'https://seal.example.test/api';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
  redirect: RequestRedirect | undefined;
}

/**
 * The Codevibe seal service as a `fetch`: it holds the key, seals document digests with
 * signed attributes it builds itself, and can be made unreachable or made to refuse.
 */
function fakeService(key: DevSeal) {
  const holder = p12Signer({ p12: key.p12, passphrase: key.passphrase });
  const state = {
    online: true,
    refuse: null as null | { status: number; error: string; message: string },
    /** Sign with this key instead, as after the service changed its certificate. */
    signWith: null as DevSeal | null,
    calls: [] as Call[],
    previous: [] as { pem: string; sha256: string; until: string }[],
    /** The service's own clock, which goes into what it signs. */
    signingTime: new Date(Math.floor(Date.now() / 1000) * 1000),
    /** Changes the signed attributes on their way back, as a service gone wrong would. */
    tamper: (attributes: Uint8Array): Uint8Array => attributes,
  };
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      redirect: init?.redirect,
    };
    state.calls.push(call);
    if (!state.online) throw new TypeError('fetch failed');
    if (call.url === `${SERVICE}/v1/seal/certificates`) {
      return json(200, {
        current: { pem: key.certificatePem, sha256: key.sha256 },
        previous: state.previous,
      });
    }
    if (call.url !== `${SERVICE}/v1/seal/sign`) return json(404, {});
    if (state.refuse) {
      const { status, ...body } = state.refuse;
      return json(status, body, status === 429 ? { 'retry-after': '30' } : {});
    }
    const made = state.signWith
      ? p12Signer({ p12: state.signWith.p12, passphrase: state.signWith.passphrase })
      : holder;
    const digest = Buffer.from(String(call.body?.documentDigest), 'hex');
    const sealed = await made.sealDocumentDigest(new Uint8Array(digest), {
      signingTime: state.signingTime,
    });
    return json(200, {
      requestId: call.body?.requestId,
      sealId: 'seal_1',
      algorithm: SEAL_SERVICE_ALGORITHM,
      documentDigest: call.body?.documentDigest,
      signedAttributes: Buffer.from(state.tamper(sealed.signedAttributes)).toString('base64'),
      signature: Buffer.from(sealed.signature).toString('base64'),
      certificateChain: [(state.signWith ?? key).certificatePem],
      certificateSha256: (state.signWith ?? key).sha256,
      loggedAt: '2026-12-05T10:00:00.000Z',
    });
  }) as typeof fetch;
  const signCalls = () => state.calls.filter((call) => call.url.endsWith('/v1/seal/sign'));
  return { fetch: fetchStub, state, signCalls };
}

describe('sealing through the Codevibe seal service', () => {
  let pdf: Uint8Array;
  let codevibe: DevSeal;
  let other: DevSeal;

  beforeAll(async () => {
    pdf = await makePdf(2);
    codevibe = createDevSeal({ commonName: 'Codevibe Sign', organization: 'Codevibe Technology' });
    other = createDevSeal({ commonName: 'Some Other Seal' });
  });

  async function server(
    service: ReturnType<typeof fakeService>,
    overrides: Partial<SignServerOptions> = {},
  ) {
    let now = Date.now();
    const sealer = await codevibeSealer({
      apiKey: API_KEY,
      serviceUrl: SERVICE,
      sealedFor: 'Acme Private Limited',
      fetch: service.fetch,
    });
    const h = harness({
      pdf: defaultPdfEngine,
      clock: { now: () => new Date(now) },
      sealer,
      ...overrides,
    });
    return {
      ...h,
      advance(ms: number) {
        now += ms;
      },
    };
  }

  type Server = Awaited<ReturnType<typeof server>>;

  async function complete(h: Server) {
    const created = await h.call('POST', '/v1/envelopes', {
      body: {
        title: 'Offer letter',
        send: true,
        documents: [{ name: 'offer.pdf', content: Buffer.from(pdf).toString('base64') }],
        recipients: [
          { key: 'asha', name: 'Asha Rao', email: 'asha@example.com', auth: 'email_link' },
        ],
        fields: [
          { recipient: 'asha', type: 'signature', page: 1, x: 72, y: 600, width: 180, height: 48 },
        ],
      },
    });
    expect(created.status).toBe(201);
    const envelope = created.json;
    const signed = await h.call('POST', `/v1/sign/${h.tokenFor('asha@example.com')}/submit`, {
      body: { consent: true, values: [{ fieldId: envelope.fields[0].id, value: PNG }] },
    });
    expect(signed.json).toMatchObject({ envelopeStatus: 'completed' });
    const documentId: string = envelope.documents[0].id;
    const sealedKey = `envelopes/${envelope.id}/documents/${documentId}/sealed.pdf`;
    const sealed = () =>
      h.call('GET', `/v1/envelopes/${envelope.id}/documents/${documentId}?version=sealed`);
    return { envelope, documentId, sealedKey, sealed };
  }

  const completedMails = (h: Server) =>
    h.mailer.sent.filter((m) => m.subject.startsWith('Completed'));

  it('seals with the service certificate and sends the document digest, never the document', async () => {
    const service = fakeService(codevibe);
    const h = await server(service);
    const { sealedKey } = await complete(h);

    const file = await h.files.get(sealedKey);
    const check = await verify(file!, { trust: { fingerprints: [codevibe.sha256] } });
    expect(check).toMatchObject({ valid: true, signer: { commonName: 'Codevibe Sign' } });

    const [call] = service.signCalls();
    expect(service.signCalls()).toHaveLength(1);
    expect(call!.method).toBe('POST');
    expect(call!.headers.authorization).toBe(`Bearer ${API_KEY}`);
    // Redirects are refused, so the key cannot follow one to another host.
    expect(call!.redirect).toBe('error');
    expect(Object.keys(call!.body!).sort()).toEqual([
      'algorithm',
      'documentDigest',
      'requestId',
      'sealedFor',
    ]);
    expect(call!.body).toMatchObject({
      algorithm: 'RSASSA-PKCS1-v1_5-SHA256',
      sealedFor: 'Acme Private Limited',
    });
    expect(call!.body!.documentDigest).toMatch(/^[0-9a-f]{64}$/);
    // What was sent is the digest of the document, not of anything this server built to be
    // signed: the service built the signed attributes, and their digest is another one.
    expect(call!.body!.documentDigest).not.toBe(check.signedDigest);
    expect(call!.body!.requestId).toMatch(UUID);
    expect(call!.body!.requestId).toBe(sealRequestId(String(call!.body!.documentDigest)));
    // The time of the seal is the service's clock.
    expect(check.signedAt).toBe(service.state.signingTime.toISOString());
  });

  it('keeps the seal pending when the service returns attributes for something else', async () => {
    const service = fakeService(codevibe);
    // One byte of the returned attributes changed: no longer what was signed, or no longer
    // a seal of this document.
    service.state.tamper = (attributes) => {
      const changed = Uint8Array.from(attributes);
      changed[changed.length - 1] = changed[changed.length - 1]! ^ 0x01;
      return changed;
    };
    const h = await server(service);
    const { sealedKey } = await complete(h);
    expect(await h.files.get(sealedKey)).toBeNull();
    expect(completedMails(h)).toHaveLength(0);
    expect(h.logs.some((l) => l.message.startsWith('job failed'))).toBe(true);
  });

  it('asks for the certificate without the key', async () => {
    const service = fakeService(codevibe);
    await server(service);
    const [call] = service.state.calls;
    expect(call).toMatchObject({ url: `${SERVICE}/v1/seal/certificates`, method: 'GET' });
    expect(call!.headers.authorization).toBeUndefined();
  });

  it('keeps the seal pending while the service is unreachable, and seals once it answers', async () => {
    const service = fakeService(codevibe);
    const h = await server(service);
    service.state.online = false;
    const { sealedKey, sealed } = await complete(h);

    expect(await h.files.get(sealedKey)).toBeNull();
    expect((await sealed()).status).toBe(409);
    expect(completedMails(h)).toHaveLength(0);
    expect(h.logs).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        message: 'job failed, will retry',
        meta: expect.objectContaining({
          kind: 'seal',
          error: expect.stringContaining('could not be reached'),
        }),
      }),
    );

    h.advance(RETRY_DELAYS_MS[0]!);
    await h.server.tick();
    expect(await h.files.get(sealedKey)).toBeNull();

    service.state.online = true;
    h.advance(RETRY_DELAYS_MS[1]!);
    await h.server.tick();
    const file = await h.files.get(sealedKey);
    expect((await verify(file!, { trust: { fingerprints: [codevibe.sha256] } })).valid).toBe(true);
    expect((await sealed()).status).toBe(200);
    expect(completedMails(h)).toHaveLength(1);
  });

  it('never gives up and never seals with another key while the service is away', async () => {
    const service = fakeService(codevibe);
    const h = await server(service);
    service.state.online = false;
    const { sealedKey } = await complete(h);

    for (let attempt = 0; attempt < (RETRY_DELAYS_MS.length + 1) * 2; attempt += 1) {
      h.advance(SIGNER_RETRY_MS);
      const { jobs, failedJobs } = await h.server.tick();
      expect({ attempt, jobs, failedJobs }).toEqual({ attempt, jobs: 1, failedJobs: 1 });
      // Nothing is stored in its place: no file, sealed with any key at all.
      expect(await h.files.get(sealedKey)).toBeNull();
    }
    expect(h.logs.some((l) => l.message === 'job failed for the last time')).toBe(false);

    service.state.online = true;
    h.advance(SIGNER_RETRY_MS);
    await h.server.tick();
    const file = await h.files.get(sealedKey);
    expect((await verify(file!, { trust: { fingerprints: [codevibe.sha256] } })).valid).toBe(true);
  });

  it.each([
    [401, 'unauthorized', 'The API key is not valid. Create a new key and try again.'],
    [402, 'payment_required', 'This account has no seal credits left. Buy credits to go on.'],
    [403, 'not_verified', 'Business verification is not approved yet.'],
    [403, 'scope_missing', 'This API key has no seal scope.'],
    [403, 'suspended', 'This account is suspended. Write to support.'],
    [429, 'rate_limited', 'Too many seals. Try again shortly.'],
    [503, 'seal_unavailable', 'The seal key is not available right now.'],
  ])('keeps the seal pending when the service answers %i %s', async (status, error, message) => {
    const service = fakeService(codevibe);
    const h = await server(service);
    service.state.refuse = { status, error, message };
    const { sealedKey } = await complete(h);

    expect(await h.files.get(sealedKey)).toBeNull();
    const failed = h.logs.find((l) => l.message === 'job failed, will retry');
    // The operator reads why, in the service's own words.
    expect(failed?.meta?.error).toContain(`(${error})`);
    expect(failed?.meta?.error).toContain(message);

    // Still waiting long after an ordinary job would have been dropped.
    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length + 3; attempt += 1) {
      h.advance(SIGNER_RETRY_MS);
      await h.server.tick();
    }
    expect(h.logs.some((l) => l.message === 'job failed for the last time')).toBe(false);
    expect(await h.files.get(sealedKey)).toBeNull();

    // Paid, approved or back: the same job seals.
    service.state.refuse = null;
    h.advance(SIGNER_RETRY_MS);
    await h.server.tick();
    expect(await h.files.get(sealedKey)).not.toBeNull();
  });

  it('never writes the API key to the log', async () => {
    const service = fakeService(codevibe);
    const h = await server(service);
    service.state.refuse = { status: 401, error: 'unauthorized', message: 'Not a valid key.' };
    await complete(h);
    service.state.refuse = null;
    service.state.online = false;
    h.advance(SIGNER_RETRY_MS);
    await h.server.tick();
    expect(h.logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(h.logs)).not.toContain(API_KEY);
    expect(JSON.stringify(h.logs)).not.toContain(API_KEY.slice(4, 24));
  });

  it('keeps the seal pending when the service seals with another certificate', async () => {
    const service = fakeService(codevibe);
    const h = await server(service);
    service.state.signWith = other;
    const { sealedKey } = await complete(h);
    expect(await h.files.get(sealedKey)).toBeNull();
    const failed = h.logs.find((l) => l.message === 'job failed, will retry');
    expect(failed?.meta?.error).toContain('another certificate');
    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length + 2; attempt += 1) {
      h.advance(SIGNER_RETRY_MS);
      await h.server.tick();
    }
    expect(h.logs.some((l) => l.message === 'job failed for the last time')).toBe(false);
  });

  it('trusts the certificates the service sealed with before', async () => {
    const service = fakeService(codevibe);
    service.state.previous = [
      { pem: other.certificatePem, sha256: other.sha256, until: '2026-11-01T00:00:00.000Z' },
    ];
    const sealer = await codevibeSealer({
      apiKey: API_KEY,
      serviceUrl: SERVICE,
      fetch: service.fetch,
    });
    expect(sealer.trust?.fingerprints).toEqual([other.sha256]);
    expect(sealer.certificates).toHaveLength(1);
  });

  it('starts from a pinned certificate without asking the service', async () => {
    const service = fakeService(codevibe);
    service.state.online = false;
    const sealer = await codevibeSealer({
      apiKey: API_KEY,
      serviceUrl: SERVICE,
      certificates: [codevibe.certificatePem],
      fetch: service.fetch,
    });
    expect(service.state.calls).toHaveLength(0);
    expect(sealer.certificates).toEqual([codevibe.certificatePem]);
  });

  it('carries earlier certificates beside a pinned one, so files sealed before still verify', async () => {
    const service = fakeService(codevibe);
    service.state.online = false;
    const sealer = await codevibeSealer({
      apiKey: API_KEY,
      serviceUrl: SERVICE,
      certificates: [codevibe.certificatePem],
      previousCertificates: [other.certificatePem],
      fetch: service.fetch,
    });
    expect(service.state.calls).toHaveLength(0);
    expect(sealer.trust?.fingerprints).toEqual([other.sha256]);
    // A file sealed with the earlier certificate verifies against this sealer's trust.
    const before = await defaultPdfEngine.seal(pdf, {
      p12: other.p12,
      passphrase: other.passphrase,
    } as never);
    const check = await verify(before, {
      trust: { fingerprints: [codevibe.sha256, ...(sealer.trust?.fingerprints ?? [])] },
    });
    expect(check.valid).toBe(true);
  });

  it('says so when the certificate cannot be read at start-up', async () => {
    const service = fakeService(codevibe);
    service.state.online = false;
    const error = await codevibeSealer({
      apiKey: API_KEY,
      serviceUrl: SERVICE,
      fetch: service.fetch,
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(SealServiceError);
    expect((error as SealServiceError).code).toBe('unreachable');
  });

  it('refuses a certificate that does not match its fingerprint', async () => {
    const lying = (async () =>
      new Response(
        JSON.stringify({
          current: { pem: other.certificatePem, sha256: codevibe.sha256 },
          previous: [],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(fetchSealCertificates({ serviceUrl: SERVICE, fetch: lying })).rejects.toThrow(
      'does not match the fingerprint',
    );
  });

  describe('the signer on its own', () => {
    const signer = (service: ReturnType<typeof fakeService>) =>
      codevibeSealSigner({
        apiKey: API_KEY,
        serviceUrl: SERVICE,
        certificates: [codevibe.certificatePem],
        fetch: service.fetch,
      });
    const documentDigest = new Uint8Array(
      createHash('sha256').update('the bytes of a document the seal covers').digest(),
    );

    it('returns attributes the service built and a signature the certificate verifies', async () => {
      const service = fakeService(codevibe);
      const sealed = await signer(service).signDocumentDigest!(documentDigest);
      const key = new X509Certificate(codevibe.certificatePem).publicKey;
      const { verify: check } = await import('node:crypto');
      expect(check('RSA-SHA256', sealed.signedAttributes, key, sealed.signature)).toBe(true);
      expect(service.signCalls()[0]!.body!.documentDigest).toBe(
        Buffer.from(documentDigest).toString('hex'),
      );
      expect(service.signCalls()[0]!.body).not.toHaveProperty('sealedFor');
      expect(service.signCalls()[0]!.body).not.toHaveProperty('digest');
    });

    it('never sends bytes built here to be signed', async () => {
      const service = fakeService(codevibe);
      const data = new Uint8Array(Buffer.from('signed attributes built by a caller'));
      await expect(signer(service).sign(data)).rejects.toMatchObject({
        code: 'SEAL_FAILED',
        details: { reason: 'signer_needs_document_digest' },
      });
      expect(service.state.calls).toHaveLength(0);
    });

    it('asks again under the same request id, so a retry is charged once', async () => {
      const service = fakeService(codevibe);
      await signer(service).signDocumentDigest!(documentDigest);
      await signer(service).signDocumentDigest!(documentDigest);
      const [first, second] = service.signCalls();
      expect(first!.body!.requestId).toBe(second!.body!.requestId);
    });

    it.each([
      ['a body that is not JSON', new Response('<html>Bad gateway</html>', { status: 502 })],
      ['an answer without a signature', new Response(JSON.stringify({}), { status: 200 })],
      [
        'an answer for another request',
        new Response(
          JSON.stringify({
            requestId: '00000000-0000-4000-8000-000000000000',
            algorithm: SEAL_SERVICE_ALGORITHM,
            documentDigest: Buffer.from(documentDigest).toString('hex'),
            signedAttributes: 'AAAA',
            signature: 'AAAA',
            certificateSha256: 'a'.repeat(64),
          }),
          { status: 200 },
        ),
      ],
      [
        'an answer in the old form, without signed attributes',
        new Response(
          JSON.stringify({
            requestId: sealRequestId(Buffer.from(documentDigest).toString('hex')),
            algorithm: SEAL_SERVICE_ALGORITHM,
            signature: 'AAAA',
            certificateSha256: 'a'.repeat(64),
          }),
          { status: 200 },
        ),
      ],
    ])('fails as a service error on %s', async (_name, response) => {
      const stub = (async () => response.clone()) as unknown as typeof fetch;
      const made = codevibeSealSigner({
        apiKey: API_KEY,
        serviceUrl: SERVICE,
        certificates: [codevibe.certificatePem],
        fetch: stub,
      });
      await expect(made.signDocumentDigest!(documentDigest)).rejects.toBeInstanceOf(
        SealServiceError,
      );
    });

    it('needs a key and the certificate', () => {
      const service = fakeService(codevibe);
      const make = (options: object) => () =>
        codevibeSealSigner({
          apiKey: API_KEY,
          serviceUrl: SERVICE,
          certificates: [codevibe.certificatePem],
          fetch: service.fetch,
          ...options,
        });
      expect(make({ apiKey: '' })).toThrow('needs an API key');
      expect(make({ apiKey: 'short' })).toThrow('needs an API key');
      expect(make({ certificates: [] })).toThrow('needs the seal certificate');
      expect(make({ sealedFor: 'x'.repeat(201) })).toThrow('200 characters');
    });
  });

  describe('the service address', () => {
    it('defaults to the Codevibe cloud', () => {
      expect(sealServiceBase(undefined)).toBe(CODEVIBE_SEAL_URL);
      expect(sealServiceBase('https://sign.example.com/api/')).toBe('https://sign.example.com/api');
    });

    it('allows http only for this machine', () => {
      expect(sealServiceBase('http://localhost:3000/api')).toBe('http://localhost:3000/api');
      expect(() => sealServiceBase('http://sign.example.com/api')).toThrow('must use https');
      expect(() => sealServiceBase('file:///etc/passwd')).toThrow('must use https');
      expect(() => sealServiceBase('not a url')).toThrow('absolute URL');
    });

    it('refuses credentials, a query or a fragment in it', () => {
      for (const url of [
        'https://user:pass@sign.example.com/api',
        'https://sign.example.com/api?x=1',
        'https://sign.example.com/api#x',
      ]) {
        expect(() => sealServiceBase(url)).toThrow('must not carry');
      }
    });
  });
});

describe('seal service configuration from the environment', () => {
  const BASE = {
    DATABASE_URL: 'postgres://sign:sign@localhost:5432/sign',
    PUBLIC_URL: 'https://sign.example.com',
    SMTP_HOST: 'smtp.example.com',
    SMTP_FROM: 'Sign <sign@example.com>',
    API_KEYS: 'k'.repeat(40),
  };
  const P12 = { SEAL_P12_BASE64: 'AQID', SEAL_P12_PASSPHRASE: 'secret' };
  const problems = (env: Record<string, string>) => {
    try {
      configFromEnv(env);
      return [];
    } catch (error) {
      return (error as { details?: { problems?: string[] } }).details?.problems ?? [];
    }
  };

  it('keeps a server with its own certificate exactly as it was', () => {
    const { seal } = configFromEnv({ ...BASE, ...P12 }).server;
    expect(seal).toEqual({ p12: new Uint8Array([1, 2, 3]), passphrase: 'secret' });
  });

  it('still asks for a certificate when neither is set', () => {
    expect(problems(BASE)).toEqual([
      'SEAL_P12_BASE64 is required',
      'SEAL_P12_PASSPHRASE is required',
    ]);
  });

  it('seals through the service when its key is set', () => {
    const { seal } = configFromEnv({
      ...BASE,
      CODEVIBE_SEAL_API_KEY: ` ${API_KEY} `,
      CODEVIBE_SEAL_FOR: '  Acme   Private Limited ',
      SEAL_REASON: 'Signed with Acme Sign',
    }).server;
    expect(seal).toEqual({
      service: { apiKey: API_KEY, sealedFor: 'Acme Private Limited' },
      reason: 'Signed with Acme Sign',
    });
  });

  it('takes another service address and a pinned certificate', () => {
    const pem = createDevSeal({ commonName: 'Pinned' }).certificatePem;
    const { seal } = configFromEnv({
      ...BASE,
      CODEVIBE_SEAL_API_KEY: API_KEY,
      CODEVIBE_SEAL_URL: 'https://staging.sign.example.com/api',
      CODEVIBE_SEAL_CERTIFICATES_BASE64: Buffer.from(pem).toString('base64'),
    }).server;
    expect(seal.service).toMatchObject({ url: 'https://staging.sign.example.com/api' });
    expect(seal.service?.certificates).toHaveLength(1);
    expect(seal.service).not.toHaveProperty('previousCertificates');
  });

  it('takes the certificates the service sealed with before', () => {
    const pem = createDevSeal({ commonName: 'Pinned' }).certificatePem;
    const earlier = createDevSeal({ commonName: 'Earlier' }).certificatePem;
    const { seal } = configFromEnv({
      ...BASE,
      CODEVIBE_SEAL_API_KEY: API_KEY,
      CODEVIBE_SEAL_CERTIFICATES_BASE64: Buffer.from(pem).toString('base64'),
      CODEVIBE_SEAL_PREVIOUS_CERTIFICATES_BASE64: Buffer.from(earlier).toString('base64'),
    }).server;
    expect(seal.service?.previousCertificates).toEqual([earlier.trim()]);
  });

  it('refuses a certificate of its own and the service together', () => {
    expect(problems({ ...BASE, ...P12, CODEVIBE_SEAL_API_KEY: API_KEY })).toEqual([
      'Set either SEAL_P12_BASE64 (your own certificate) or CODEVIBE_SEAL_API_KEY (the Codevibe seal service), not both',
    ]);
  });

  it('names what is wrong with the service settings, never the key', () => {
    const found = problems({
      ...BASE,
      CODEVIBE_SEAL_API_KEY: 'too-short-key',
      CODEVIBE_SEAL_URL: 'http://sign.example.com/api',
      CODEVIBE_SEAL_FOR: 'x'.repeat(201),
      CODEVIBE_SEAL_CERTIFICATES_BASE64: 'bm90IGEgY2VydGlmaWNhdGU=',
    });
    expect(found).toEqual([
      'CODEVIBE_SEAL_API_KEY must be a Codevibe Sign API key with the seal scope',
      'CODEVIBE_SEAL_URL must be an https:// URL',
      'CODEVIBE_SEAL_FOR must be 200 characters or fewer',
      'CODEVIBE_SEAL_CERTIFICATES_BASE64 must be base64 of the seal certificate in PEM form',
    ]);
    expect(found.join(' ')).not.toContain('too-short-key');
  });

  it('builds the sealer of a key file without touching the network', async () => {
    const own = { p12: new Uint8Array([1, 2, 3]), passphrase: 'secret', reason: 'Mine' };
    expect(await standaloneSealer(own)).toBe(own);
  });
});
