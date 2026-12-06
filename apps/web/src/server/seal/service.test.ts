import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { createDevSeal, p12Signer, seal, verify as verifyPdf } from '@codevibe_technology/sign-pdf';
import {
  codevibeSealSigner,
  memoryRateLimiter,
  SEAL_SERVICE_ALGORITHM,
} from '@codevibe_technology/sign-server';
import forge from 'node-forge';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import type { Plan } from '@/lib/plans';
import { memorySealStore, type MemorySealAccount } from './memory-store';
import {
  createSealService,
  parseSealRequest,
  type SealHttpRequest,
  type SealKeyHolder,
  type SealLimits,
} from './service';

const API_KEY = 'cvs_live_test_key_for_the_seal_service_0001';
const OTHER_KEY = 'cvs_live_test_key_for_the_seal_service_0002';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const DIGEST = hash('the bytes of a document a seal covers');
const REQUEST_ID = '0b0e4d5c-6f3a-4c1e-9a55-1f2e3d4c5b6a';
const OTHER_REQUEST_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const NOW = new Date('2026-12-05T10:00:00.000Z');
const CERTIFICATE_SHA = 'ab'.repeat(32);

/** The seal key of the service in these tests. */
const SEAL = createDevSeal({ commonName: 'Codevibe Sign', organization: 'Codevibe Technology' });
const sealKey = p12Signer({ p12: SEAL.p12, passphrase: SEAL.passphrase });
const publicKey = createPublicKey(SEAL.certificatePem);
const signedDigestOf = (body: unknown) =>
  createHash('sha256')
    .update(Buffer.from((body as { signedAttributes: string }).signedAttributes, 'base64'))
    .digest('hex');

function holder(overrides: Partial<SealKeyHolder> = {}): SealKeyHolder {
  return {
    certificate: async () => ({
      chain: ['-----LEAF-----', '-----ISSUER-----'],
      sha256: CERTIFICATE_SHA,
    }),
    previous: async () => [],
    sealDocumentDigest: (documentDigest, signingTime) =>
      sealKey.sealDocumentDigest(documentDigest, { signingTime }),
    ...overrides,
  };
}

interface Setup {
  account?: Partial<MemorySealAccount> | null;
  scopes?: string[];
  limits?: Partial<SealLimits>;
  includedPlans?: Plan[];
  keyHolder?: () => SealKeyHolder;
  /** A clock that does not move while the service waits for the next second. */
  stuckClock?: boolean;
}

function setup(options: Setup = {}) {
  const memory = memorySealStore();
  memory.keys.set(hash(API_KEY), {
    id: 'key_1',
    accountId: 'acct_1',
    scopes: options.scopes ?? ['seal'],
    keyHash: hash(API_KEY),
  });
  if (options.account !== null) {
    memory.accounts.set('acct_1', {
      status: 'approved',
      internal: false,
      organisationName: 'Acme Private Limited',
      plan: 'free',
      credits: 5,
      ...options.account,
    });
  }
  const lines: { message: string; meta: unknown }[] = [];
  let clock = NOW.getTime();
  let seals = 0;
  const waits: number[] = [];
  const service = createSealService({
    store: memory.store,
    keyHolder: options.keyHolder ?? (() => holder()),
    limiter: memoryRateLimiter(),
    now: () => new Date(clock),
    newSealId: () => `seal_${++seals}`,
    includedPlans: () => options.includedPlans ?? [],
    limits: options.limits,
    settingsUrl: 'https://sign.example/dashboard',
    log: (message, meta) => lines.push({ message, meta }),
    // Waiting is the clock moving on; no test sleeps.
    wait: async (ms) => {
      waits.push(ms);
      if (!options.stuckClock) clock += ms;
    },
  });
  return {
    ...memory,
    service,
    lines,
    waits,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function request(
  body: unknown = {
    documentDigest: DIGEST,
    algorithm: SEAL_SERVICE_ALGORITHM,
    requestId: REQUEST_ID,
  },
  overrides: Partial<SealHttpRequest> = {},
): SealHttpRequest {
  return {
    authorization: `Bearer ${API_KEY}`,
    address: '203.0.113.7',
    contentType: 'application/json',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...overrides,
  };
}

const errorOf = (answer: { body: unknown }) => (answer.body as { error: string }).error;
const messageOf = (answer: { body: unknown }) => (answer.body as { message: string }).message;

describe('POST /v1/seal/sign', () => {
  it('seals the document digest, logs the seal and takes one credit', async () => {
    const t = setup();
    const answer = await t.service.sign(request());
    expect(answer.status).toBe(200);
    expect(answer.headers['cache-control']).toBe('no-store');
    const body = answer.body as unknown as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      'algorithm',
      'certificateChain',
      'certificateSha256',
      'documentDigest',
      'loggedAt',
      'requestId',
      'sealId',
      'signature',
      'signedAttributes',
    ]);
    expect(body).toMatchObject({
      documentDigest: DIGEST,
      requestId: REQUEST_ID,
      sealId: 'seal_1',
      algorithm: SEAL_SERVICE_ALGORITHM,
      certificateChain: ['-----LEAF-----', '-----ISSUER-----'],
      certificateSha256: CERTIFICATE_SHA,
      loggedAt: NOW.toISOString(),
    });
    // The signature is over the attributes the service built and returned.
    expect(
      cryptoVerify(
        'sha256',
        Buffer.from(body.signedAttributes as string, 'base64'),
        publicKey,
        Buffer.from(body.signature as string, 'base64'),
      ),
    ).toBe(true);
    expect(t.accounts.get('acct_1')?.credits).toBe(4);
    expect(t.log).toHaveLength(1);
    expect(t.log[0]).toMatchObject({
      accountId: 'acct_1',
      apiKeyId: 'key_1',
      digest: DIGEST,
      sealedFor: 'Acme Private Limited',
      namedCustomer: null,
      billed: true,
    });
  });

  describe('who a seal is for', () => {
    const named = (sealedFor: string, requestId = REQUEST_ID) =>
      request({
        documentDigest: DIGEST,
        algorithm: SEAL_SERVICE_ALGORITHM,
        requestId,
        sealedFor,
      });

    it('refuses an ordinary verified account that names somebody else', async () => {
      // The attack: a verified account ("Acme Private Limited") seals a file of its own
      // making and says it is for a bank, so the public verify page says
      // "Sealed by Codevibe for Victim Bank Limited".
      const t = setup();
      const answer = await t.service.sign(named('Victim Bank Limited'));
      expect(answer.status).toBe(400);
      expect(errorOf(answer)).toBe('bad_request');
      // The refusal says what to do.
      expect(messageOf(answer)).toContain('"Acme Private Limited"');
      expect(messageOf(answer)).toContain('left out');
      expect(messageOf(answer)).toContain('https://sign.example/dashboard');
      // Nothing was signed, logged or charged, and no log line names the bank.
      expect(JSON.stringify(answer.body)).not.toContain('signature');
      expect(t.log).toHaveLength(0);
      expect(t.accounts.get('acct_1')?.credits).toBe(5);
    });

    it('seals for the verified organisation whatever spelling of it the request sends', async () => {
      const t = setup();
      const answer = await t.service.sign(named('  acme   PRIVATE limited '));
      expect(answer.status).toBe(200);
      expect(t.log[0]).toMatchObject({ sealedFor: 'Acme Private Limited', namedCustomer: null });
      expect(await t.service.lookup(signedDigestOf(answer.body))).toEqual({
        sealId: 'seal_1',
        sealedFor: 'Acme Private Limited',
        sealedAt: NOW.toISOString(),
      });
    });

    it('lets no kind of ordinary account name somebody else', async () => {
      for (const account of [
        { plan: 'cloud' as Plan },
        { credits: 500 },
        { organisationName: 'Victim Bank Limited (India) Pvt Ltd' },
      ]) {
        const t = setup({ account, includedPlans: ['cloud'] });
        const answer = await t.service.sign(named('Victim Bank Limited'));
        expect(answer.status).toBe(400);
        expect(t.log).toHaveLength(0);
      }
    });

    it('seals for the internal account, and keeps the customer it names in the log only', async () => {
      const t = setup({ account: { internal: true, organisationName: 'Hrvibe' } });
      const answer = await t.service.sign(named('  Utkarsh   Traders '));
      expect(answer.status).toBe(200);
      // The seal is for the verified account. The customer's name is the account's word,
      // kept for the service's own records.
      expect(t.log[0]).toMatchObject({ sealedFor: 'Hrvibe', namedCustomer: 'Utkarsh Traders' });
      // Nothing public carries it: not the answer to the caller, not the verify lookup.
      expect(JSON.stringify(answer.body)).not.toContain('Utkarsh');
      const found = await t.service.lookup(signedDigestOf(answer.body));
      expect(found).toEqual({
        sealId: 'seal_1',
        sealedFor: 'Hrvibe',
        sealedAt: NOW.toISOString(),
      });
      expect(JSON.stringify(found)).not.toContain('Utkarsh');
    });

    it('lets an internal account put nothing in front of its own name', async () => {
      // The attack: text of the caller's choosing that leads the public line, such as
      // "Victim Bank Limited" or a name that hides the rest with direction marks.
      const t = setup({ account: { internal: true, organisationName: 'Hrvibe' } });
      const answer = await t.service.sign(named('Victim Bank Limited'));
      expect(answer.status).toBe(200);
      expect(await t.service.lookup(signedDigestOf(answer.body))).toMatchObject({
        sealedFor: 'Hrvibe',
      });
    });

    it('seals for the internal account itself when it names nobody', async () => {
      const t = setup({ account: { internal: true, organisationName: 'Hrvibe' } });
      await t.service.sign(request());
      expect(t.log[0]).toMatchObject({ sealedFor: 'Hrvibe', namedCustomer: null });
    });

    it('refuses to seal under a stored name that holds invisible characters', async () => {
      // A name approved or set before names were checked: it is checked when a seal is asked
      // for, so it never reaches the verify page.
      for (const organisationName of [
        'Acme\u202Edtl knaB',
        'Acme\u200B Private Limited',
        'Acme\u3164Private Limited',
        'Acme\u2800Limited',
        'State B\u0430nk of India',
        'Acme \uE000 Limited',
      ]) {
        for (const internal of [false, true]) {
          const t = setup({ account: { internal, organisationName } });
          const answer = await t.service.sign(request());
          expect(answer.status).toBe(403);
          expect(errorOf(answer)).toBe('not_verified');
          expect(messageOf(answer)).toContain('cannot be printed as it is');
          expect(messageOf(answer)).toMatch(/U\+[0-9A-F]{4}/);
          expect(t.log).toHaveLength(0);
          expect(t.accounts.get('acct_1')?.credits).toBe(5);
        }
      }
    });

    it('refuses an account with no verified name, internal or not', async () => {
      const t = setup({ account: { internal: true, organisationName: null } });
      const answer = await t.service.sign(named('Utkarsh Traders'));
      expect(answer.status).toBe(403);
      expect(errorOf(answer)).toBe('not_verified');
      expect(t.log).toHaveLength(0);
    });
  });

  describe('what the service signs', () => {
    it('never signs bytes the caller chose: there is no digest oracle', async () => {
      // The attack: build signed attributes (or a certificate, or anything) with a signing
      // time of your choosing, send their SHA-256 as the digest, and get back a signature
      // that verifies over your bytes.
      const chosen = Buffer.from(
        'signed attributes an attacker built, with a time of their choosing',
      );
      const t = setup();
      const answer = await t.service.sign(
        request({
          documentDigest: hash(chosen.toString()),
          algorithm: SEAL_SERVICE_ALGORITHM,
          requestId: REQUEST_ID,
        }),
      );
      expect(answer.status).toBe(200);
      const body = answer.body as unknown as { signature: string; signedAttributes: string };
      const signature = Buffer.from(body.signature, 'base64');
      expect(cryptoVerify('sha256', chosen, publicKey, signature)).toBe(false);
      // What it does verify over is the service's own attributes, which only hold the
      // digest as the message digest of a document.
      const attributes = Buffer.from(body.signedAttributes, 'base64');
      expect(cryptoVerify('sha256', attributes, publicKey, signature)).toBe(true);
      expect(attributes[0]).toBe(0x31);
      expect(attributes.includes(createHash('sha256').update(chosen).digest())).toBe(true);
    });

    const secondAccount = (t: ReturnType<typeof setup>) => {
      t.keys.set(hash(OTHER_KEY), {
        id: 'key_2',
        accountId: 'acct_2',
        scopes: ['seal'],
        keyHash: hash(OTHER_KEY),
      });
      t.accounts.set('acct_2', {
        status: 'approved',
        internal: false,
        organisationName: 'Second Private Limited',
        plan: 'free',
        credits: 3,
      });
      return request(undefined, { authorization: `Bearer ${OTHER_KEY}` });
    };

    it('logs each set of signed attributes once, so a file names exactly one account', async () => {
      // Two accounts seal the same digest in the same second: the attributes would be the
      // same bytes, and the same file would then answer to both names. The second request
      // is not turned away for it: the service waits for the next second and signs again.
      const t = setup();
      const other = secondAccount(t);
      t.advance(250);
      const first = await t.service.sign(request());
      const second = await t.service.sign(other);
      expect(second.status).toBe(200);
      // One wait, to just past the end of the second the first seal was made in.
      expect(t.waits).toEqual([755]);
      expect(t.accounts.get('acct_2')?.credits).toBe(2);
      expect(t.log).toHaveLength(2);
      // The attributes differ, and each seal has its own line and its own account.
      expect(signedDigestOf(second.body)).not.toBe(signedDigestOf(first.body));
      expect(await t.service.lookup(signedDigestOf(first.body))).toMatchObject({
        sealedFor: 'Acme Private Limited',
      });
      expect(await t.service.lookup(signedDigestOf(second.body))).toMatchObject({
        sealedFor: 'Second Private Limited',
      });
      const signingTime = (body: unknown) => (body as { loggedAt: string }).loggedAt;
      expect(signingTime(second.body)).toBe('2026-12-05T10:00:01.005Z');
    });

    it('gives up after three tries when the second never ends, and charges nothing', async () => {
      // Only a clock that does not move can keep the attributes the same: the bound is
      // there so a request can never wait without end.
      const t = setup({ stuckClock: true });
      const other = secondAccount(t);
      await t.service.sign(request());
      const second = await t.service.sign(other);
      expect(second.status).toBe(503);
      expect(errorOf(second)).toBe('seal_unavailable');
      expect(second.headers['retry-after']).toBe('2');
      expect(t.waits).toHaveLength(2);
      expect(t.accounts.get('acct_2')?.credits).toBe(3);
      expect(t.log).toHaveLength(1);
      // The same request goes through once the clock has moved on.
      t.advance(1000);
      expect((await t.service.sign(other)).status).toBe(200);
    });

    it('lets another account delay a caller by one second at most, not turn it away', async () => {
      // The attack: an account that knows a digest another caller is about to seal keeps
      // sealing it, so the caller's request collides again and again.
      const t = setup({ account: { credits: 50 } });
      const victim = secondAccount(t);
      for (let round = 0; round < 5; round += 1) {
        const attacker = await t.service.sign(
          request({
            documentDigest: DIGEST,
            algorithm: SEAL_SERVICE_ALGORITHM,
            requestId: `0b0e4d5c-6f3a-4c1e-9a55-1f2e3d4c5b${String(round).padStart(2, '0')}`,
          }),
        );
        expect(attacker.status).toBe(200);
      }
      const answer = await t.service.sign(victim);
      expect(answer.status).toBe(200);
      expect(t.waits.length).toBeGreaterThan(0);
      expect(Math.max(...t.waits)).toBeLessThanOrEqual(1005);
    });

    it('refuses the old request form, which sent a digest of signed attributes', async () => {
      const t = setup();
      const answer = await t.service.sign(
        request({ digest: DIGEST, algorithm: SEAL_SERVICE_ALGORITHM, requestId: REQUEST_ID }),
      );
      expect(answer.status).toBe(400);
      expect(messageOf(answer)).toContain('documentDigest');
      expect(t.log).toHaveLength(0);
    });

    it('puts its own clock in what it signs, not a time from the caller', async () => {
      const t = setup();
      const answer = await t.service.sign(request());
      const attributes = forge.asn1.fromDer(
        Buffer.from(
          (answer.body as unknown as { signedAttributes: string }).signedAttributes,
          'base64',
        ).toString('binary'),
      );
      const times = (attributes.value as forge.asn1.Asn1[])
        .filter(
          (attribute) =>
            forge.asn1.derToOid((attribute.value as forge.asn1.Asn1[])[0]!.value as string) ===
            '1.2.840.113549.1.9.5',
        )
        .map((attribute) =>
          forge.asn1
            .utcTimeToDate(
              ((attribute.value as forge.asn1.Asn1[])[1]!.value as forge.asn1.Asn1[])[0]!
                .value as string,
            )
            .toISOString(),
        );
      expect(times).toEqual([NOW.toISOString()]);
    });

    it('seals a real PDF end to end through the client, and the log finds it', async () => {
      const t = setup();
      const service = createSealService({
        store: t.store,
        keyHolder: () =>
          holder({
            certificate: async () => ({ chain: [SEAL.certificatePem], sha256: SEAL.sha256 }),
          }),
        limiter: memoryRateLimiter(),
        now: () => new Date(Math.floor(Date.now() / 1000) * 1000),
        newSealId: () => 'seal_pdf',
        includedPlans: () => [],
      });
      // The service behind a fetch, as a self-hosted server reaches it.
      const viaService = (async (_url: string | URL | Request, init?: RequestInit) => {
        const answer = await service.sign({
          authorization: new Headers(init?.headers).get('authorization'),
          address: '203.0.113.7',
          contentType: 'application/json',
          body: String(init?.body),
        });
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      }) as typeof fetch;
      const doc = await PDFDocument.create();
      doc.addPage([300, 300]);
      const sealed = await seal(await doc.save(), {
        signer: codevibeSealSigner({
          apiKey: API_KEY,
          serviceUrl: 'https://seal.example.test/api',
          certificates: [SEAL.certificatePem],
          fetch: viaService,
        }),
      });
      const check = await verifyPdf(sealed, { trust: { fingerprints: [SEAL.sha256] } });
      expect(check.valid).toBe(true);
      // The log stores the document digest, and the verify page finds the seal by the
      // digest of the attributes in the file.
      expect(t.log).toHaveLength(1);
      expect(t.log[0]!.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(t.log[0]!.digest).not.toBe(check.signedDigest);
      expect(await service.lookup(check.signedDigest!)).toMatchObject({
        sealId: 'seal_pdf',
        sealedFor: 'Acme Private Limited',
      });
      // The document digest alone finds nothing: asking for a seal over the digest of
      // somebody else's file puts no name on that file.
      expect(await service.lookup(t.log[0]!.digest!)).toBeNull();
    });
  });

  describe('400 bad_request', () => {
    const good = {
      documentDigest: DIGEST,
      algorithm: SEAL_SERVICE_ALGORITHM,
      requestId: REQUEST_ID,
    };
    const cases: [string, unknown, Partial<SealHttpRequest>?][] = [
      ['an uppercase digest', { ...good, documentDigest: DIGEST.toUpperCase() }],
      ['a short digest', { ...good, documentDigest: DIGEST.slice(2) }],
      ['a digest that is not text', { ...good, documentDigest: 12 }],
      ['another algorithm', { ...good, algorithm: 'RSASSA-PSS-SHA256' }],
      ['no algorithm', { documentDigest: DIGEST, requestId: REQUEST_ID }],
      ['a requestId that is not a UUID', { ...good, requestId: 'one' }],
      ['an uppercase requestId', { ...good, requestId: REQUEST_ID.toUpperCase() }],
      ['a field that is not in the contract', { ...good, document: 'JVBERi0=' }],
      ['a sealedFor that is too long', { ...good, sealedFor: 'x'.repeat(201) }],
      ['a sealedFor that is not text', { ...good, sealedFor: { name: 'x' } }],
      ['a sealedFor with control characters', { ...good, sealedFor: 'Acme\u0000Ltd' }],
      ['a sealedFor with a direction override', { ...good, sealedFor: 'Acme\u202Edtl knaB' }],
      ['a sealedFor with a zero-width mark', { ...good, sealedFor: 'Acme\u200B Private Limited' }],
      [
        'a sealedFor with a direction isolate',
        { ...good, sealedFor: '\u2066Acme Private Limited\u2069' },
      ],
      ['a sealedFor with a byte order mark', { ...good, sealedFor: '\uFEFFAcme Private Limited' }],
      [
        'a sealedFor with a joiner between Latin letters',
        { ...good, sealedFor: 'Ac\u200Dme Limited' },
      ],
      ['a sealedFor with a joiner at its end', { ...good, sealedFor: 'रक्षा ट्रेडर्स\u200D' }],
      ['a sealedFor with a Hangul filler', { ...good, sealedFor: 'Acme\u3164Private Limited' }],
      ['a sealedFor with a Hangul choseong filler', { ...good, sealedFor: 'Acme\u115F Limited' }],
      ['a sealedFor with a Hangul jungseong filler', { ...good, sealedFor: 'Acme\u1160 Limited' }],
      ['a sealedFor with a halfwidth Hangul filler', { ...good, sealedFor: 'Acme\uFFA0Limited' }],
      ['a sealedFor with a blank Braille pattern', { ...good, sealedFor: 'Acme\u2800Limited' }],
      ['a list', [good]],
      ['text that is not JSON', '{digest'],
      ['another content type', good, { contentType: 'text/plain' }],
      ['a body over the limit', good, { body: null }],
    ];
    it.each(cases)('refuses %s', async (_name, body, overrides) => {
      const t = setup();
      const answer = await t.service.sign(request(body, overrides));
      expect(answer.status).toBe(400);
      expect(errorOf(answer)).toBe('bad_request');
      expect(messageOf(answer)).toMatch(/\.$/);
      expect(t.log).toHaveLength(0);
      expect(t.accounts.get('acct_1')?.credits).toBe(5);
    });

    it('takes an Indian name written with a joiner inside a word', async () => {
      const t = setup({ account: { internal: true } });
      const sealedFor = 'श्री रक्\u200Dषा ट्रेडर्स';
      const answer = await t.service.sign(request({ ...good, sealedFor }));
      expect(answer.status).toBe(200);
      expect(t.log[0]).toMatchObject({ namedCustomer: sealedFor });
      // And as the verified name of an account.
      const own = setup({ account: { organisationName: sealedFor } });
      expect((await own.service.sign(request())).status).toBe(200);
    });

    it('stores a name in one form and says which character it refuses', async () => {
      const t = setup({ account: { internal: true } });
      // Full-width letters are the same name: stored as plain ones.
      const wide = await t.service.sign(
        request({ ...good, sealedFor: '\uFF35\uFF54\uFF4B\uFF41\uFF52\uFF53\uFF48   Traders' }),
      );
      expect(wide.status).toBe(200);
      expect(t.log[0]).toMatchObject({ namedCustomer: 'Utkarsh Traders' });

      const refused = async (sealedFor: string) => {
        const answer = await setup({ account: { internal: true } }).service.sign(
          request({ ...good, sealedFor }),
        );
        expect(answer.status).toBe(400);
        return messageOf(answer);
      };
      expect(await refused('Acme\u202Edtl knaB')).toContain('U+202E, after "Acme"');
      // A word that mixes alphabets reads as a name it is not: "Bank" with a Cyrillic a.
      expect(await refused('State B\u0430nk of India')).toContain(
        'exactly as on your GST or company registration',
      );
      // Whole words in another alphabet read as Latin ones too: TATA in Cyrillic and in Greek.
      expect(await refused('\u0422\u0410\u0422\u0410 Motors')).toContain('U+0422');
      expect(await refused('\u03A4\u0391\u03A4\u0391')).toContain('another alphabet');
      expect(await refused('L&\u0422 Finance')).toContain('after "L&"');
      // A ring or a stroke of another script inside an English word.
      expect(await refused('Wipr\u0966')).toContain('mixes English letters');
      expect(await refused('Re\u0964iance Industries')).toContain('U+0964');
      // A joiner between ordinary letters makes a name that looks the same and is not.
      expect(await refused('टा\u200Cटा')).toContain('U+200C');
      expect(await refused('\u00B5Tech')).toContain('Write \u00B5 as u (or micro)');
      expect(await refused('Acme \uE000')).toContain('U+E000');
      expect(await refused('Acme\uFE0F')).toContain('U+FE0F');
      // Counted after normalising, which joins the first mark to its letter.
      expect(await refused('Z\u0301\u0302\u0303\u0304\u0306\u0307algo')).toContain(
        'combining marks',
      );
      // A byte order mark at the edge is refused, not trimmed away.
      expect(await refused('\uFEFFAcme')).toContain('U+FEFF');
    });

    it('keeps sealing for names written with a legacy chillu or a word-final halant', async () => {
      // Names as Malayalam, Bengali and Hindi text has long been typed: a joiner after a
      // virama, followed by punctuation or the end.
      for (const organisationName of [
        'ഗോള്\u200Dഡ് (മലബാര്\u200D)',
        'മലബാര്\u200D, കൊച്ചി',
        'മലബാര്\u200D-കൊച്ചി',
        'মলবার্\u200D.',
        'श्रीमान्\u200C',
      ]) {
        // As the verified name of an account, stored as it was approved.
        const own = setup({ account: { organisationName } });
        const answer = await own.service.sign(request());
        expect(answer.status, organisationName).toBe(200);
        expect(await own.service.lookup(signedDigestOf(answer.body))).toMatchObject({
          sealedFor: organisationName,
        });
        // And as the customer an internal account names.
        const platform = setup({ account: { internal: true } });
        expect(
          (await platform.service.sign(request({ ...good, sealedFor: organisationName }))).status,
        ).toBe(200);
      }
    });

    it('takes a sealedFor of exactly 200 characters', async () => {
      const t = setup({ account: { internal: true } });
      const answer = await t.service.sign(request({ ...good, sealedFor: 'x'.repeat(200) }));
      expect(answer.status).toBe(200);
    });

    it('never echoes more than a little of an unknown field name', () => {
      try {
        parseSealRequest('application/json', JSON.stringify({ ['k'.repeat(500)]: 1 }));
        expect.unreachable();
      } catch (err) {
        expect((err as Error).message.length).toBeLessThan(200);
      }
    });
  });

  describe('401 unauthorized', () => {
    it.each([
      ['no header', null],
      ['a header that is not a bearer token', 'Basic abc'],
      ['an unknown key', `Bearer ${OTHER_KEY}`],
      ['an empty bearer', 'Bearer '],
    ])('refuses %s', async (_name, authorization) => {
      const t = setup();
      const answer = await t.service.sign(request(undefined, { authorization }));
      expect(answer.status).toBe(401);
      expect(errorOf(answer)).toBe('unauthorized');
      expect(t.log).toHaveLength(0);
    });

    it('refuses a key whose stored hash does not match what was presented', async () => {
      const t = setup();
      // A store that answers with the wrong row must not be believed.
      t.keys.set(hash(OTHER_KEY), {
        id: 'key_2',
        accountId: 'acct_1',
        scopes: ['seal'],
        keyHash: hash(API_KEY),
      });
      const answer = await t.service.sign(
        request(undefined, { authorization: `Bearer ${OTHER_KEY}` }),
      );
      expect(answer.status).toBe(401);
    });

    it('checks the key before the body, so a stranger learns nothing from a bad body', async () => {
      const t = setup();
      const answer = await t.service.sign(request('{not json', { authorization: null }));
      expect(answer.status).toBe(401);
    });

    it('never puts the key in a log line or in the answer', async () => {
      const t = setup();
      const answer = await t.service.sign(
        request(undefined, { authorization: `Bearer ${OTHER_KEY}` }),
      );
      expect(JSON.stringify(answer)).not.toContain(OTHER_KEY);
      expect(JSON.stringify(t.lines)).not.toContain(OTHER_KEY);
    });
  });

  describe('402 payment_required', () => {
    it('refuses a verified account with no credits, in plain words', async () => {
      const t = setup({ account: { credits: 0 } });
      const answer = await t.service.sign(request());
      expect(answer.status).toBe(402);
      expect(errorOf(answer)).toBe('payment_required');
      expect(messageOf(answer)).toContain('no seal credits left');
      expect(messageOf(answer)).toContain('https://sign.example/dashboard');
      expect(t.log).toHaveLength(0);
    });

    it('refuses when the last credit went to another request meanwhile', async () => {
      const t = setup({ account: { credits: 1 } });
      const account = t.accounts.get('acct_1')!;
      const sealDocumentDigest = holder().sealDocumentDigest;
      const service = createSealService({
        store: t.store,
        keyHolder: () =>
          holder({
            sealDocumentDigest: async (digest, at) => {
              account.credits = 0; // spent elsewhere while this one was being signed
              return sealDocumentDigest(digest, at);
            },
          }),
        limiter: memoryRateLimiter(),
        now: () => NOW,
        newSealId: () => 'seal_x',
        includedPlans: () => [],
      });
      const answer = await service.sign(request());
      expect(answer.status).toBe(402);
      expect(JSON.stringify(answer.body)).not.toContain('signature');
      expect(t.log).toHaveLength(0);
    });

    it('seals to the last credit and then stops', async () => {
      const t = setup({ account: { credits: 1 } });
      expect((await t.service.sign(request())).status).toBe(200);
      const second = await t.service.sign(
        request({
          documentDigest: DIGEST,
          algorithm: SEAL_SERVICE_ALGORITHM,
          requestId: OTHER_REQUEST_ID,
        }),
      );
      expect(second.status).toBe(402);
      expect(t.accounts.get('acct_1')?.credits).toBe(0);
    });
  });

  describe('403', () => {
    it('scope_missing: a key without the seal scope', async () => {
      const t = setup({ scopes: ['envelopes'] });
      const answer = await t.service.sign(request());
      expect(answer.status).toBe(403);
      expect(errorOf(answer)).toBe('scope_missing');
      expect(t.log).toHaveLength(0);
    });

    it.each([
      ['never asked', null, 'has not been verified yet'],
      ['pending', 'pending', 'still being reviewed'],
      ['rejected', 'rejected', 'was not approved'],
    ] as const)('not_verified: verification %s', async (_name, status, words) => {
      const t = setup({ account: { status, credits: 100 } });
      const answer = await t.service.sign(request());
      expect(answer.status).toBe(403);
      expect(errorOf(answer)).toBe('not_verified');
      expect(messageOf(answer)).toContain(words);
      expect(t.log).toHaveLength(0);
      expect(t.accounts.get('acct_1')?.credits).toBe(100);
    });

    it('not_verified: an account with no seal record at all', async () => {
      const t = setup({ account: null });
      const answer = await t.service.sign(request());
      expect(answer.status).toBe(403);
      expect(errorOf(answer)).toBe('not_verified');
    });

    it('suspended: even with credits', async () => {
      const t = setup({ account: { status: 'suspended', credits: 100 } });
      const answer = await t.service.sign(request());
      expect(answer.status).toBe(403);
      expect(errorOf(answer)).toBe('suspended');
      expect(t.log).toHaveLength(0);
    });
  });

  describe('409 replay and idempotency', () => {
    it('answers a repeated request with the same seal and charges once', async () => {
      const t = setup();
      const first = await t.service.sign(request());
      t.advance(5_000);
      const second = await t.service.sign(request());
      expect(second.status).toBe(200);
      expect(second.body).toEqual(first.body);
      expect(t.log).toHaveLength(1);
      expect(t.accounts.get('acct_1')?.credits).toBe(4);
    });

    it('answers a repeat even after the credits ran out or the account was suspended', async () => {
      const t = setup({ account: { credits: 1 } });
      const first = await t.service.sign(request());
      t.accounts.get('acct_1')!.status = 'suspended';
      const second = await t.service.sign(request());
      expect(second.status).toBe(200);
      expect(second.body).toEqual(first.body);
    });

    it('refuses the same requestId with another digest', async () => {
      const t = setup();
      await t.service.sign(request());
      const answer = await t.service.sign(
        request({
          documentDigest: hash('another'),
          algorithm: SEAL_SERVICE_ALGORITHM,
          requestId: REQUEST_ID,
        }),
      );
      expect(answer.status).toBe(409);
      expect(errorOf(answer)).toBe('replay');
      expect(t.log).toHaveLength(1);
      expect(t.accounts.get('acct_1')?.credits).toBe(4);
    });

    it('says so when the requestId belongs to a seal made before the service changed', async () => {
      // A line logged before the service kept the document digest: its digest and signed
      // attributes are null. The request cannot be compared with it, so the answer must not
      // claim it was "used for another digest".
      const t = setup();
      t.log.push({
        sealId: 'seal_old',
        accountId: 'acct_1',
        apiKeyId: 'key_1',
        requestId: REQUEST_ID,
        digest: null,
        sealedFor: 'Acme Private Limited',
        namedCustomer: null,
        certificateSha256: CERTIFICATE_SHA,
        signedAttributes: null,
        signedDigest: hash('what the old service signed'),
        signature: 'AAAA',
        billed: true,
        loggedAt: new Date('2026-12-01T10:00:00.000Z'),
      } as unknown as (typeof t.log)[number]);
      for (const documentDigest of [DIGEST, hash('another')]) {
        const answer = await t.service.sign(
          request({ documentDigest, algorithm: SEAL_SERVICE_ALGORITHM, requestId: REQUEST_ID }),
        );
        expect(answer.status).toBe(409);
        expect(errorOf(answer)).toBe('replay');
        expect(messageOf(answer)).toContain('before the service changed how it signs');
        expect(messageOf(answer)).not.toContain('another digest');
      }
      expect(t.log).toHaveLength(1);
      expect(t.accounts.get('acct_1')?.credits).toBe(5);
    });

    it('refuses when another digest took the requestId while this one was being signed', async () => {
      const t = setup();
      const sealDocumentDigest = holder().sealDocumentDigest;
      const service = createSealService({
        store: t.store,
        keyHolder: () =>
          holder({
            sealDocumentDigest: async (digest, at) => {
              await t.store.record(
                {
                  sealId: 'seal_race',
                  accountId: 'acct_1',
                  apiKeyId: 'key_1',
                  requestId: REQUEST_ID,
                  digest: hash('the other one'),
                  sealedFor: 'Acme',
                  namedCustomer: null,
                  certificateSha256: CERTIFICATE_SHA,
                  signedAttributes: 'AAAA',
                  signedDigest: hash('other attributes'),
                  signature: 'AAAA',
                  charge: true,
                },
                NOW,
              );
              return sealDocumentDigest(digest, at);
            },
          }),
        limiter: memoryRateLimiter(),
        now: () => NOW,
        newSealId: () => 'seal_late',
        includedPlans: () => [],
      });
      const answer = await service.sign(request());
      expect(answer.status).toBe(409);
      expect(t.log).toHaveLength(1);
      expect(t.accounts.get('acct_1')?.credits).toBe(4);
    });

    it('keeps request ids apart per account', async () => {
      const t = setup();
      t.keys.set(hash(OTHER_KEY), {
        id: 'key_2',
        accountId: 'acct_2',
        scopes: ['seal'],
        keyHash: hash(OTHER_KEY),
      });
      t.accounts.set('acct_2', {
        status: 'approved',
        internal: false,
        organisationName: 'Beta LLP',
        plan: 'free',
        credits: 1,
      });
      await t.service.sign(request());
      const answer = await t.service.sign(
        request(
          {
            documentDigest: hash('beta file'),
            algorithm: SEAL_SERVICE_ALGORITHM,
            requestId: REQUEST_ID,
          },
          { authorization: `Bearer ${OTHER_KEY}` },
        ),
      );
      expect(answer.status).toBe(200);
      expect(t.log).toHaveLength(2);
    });
  });

  describe('429 rate_limited', () => {
    const next = (n: number) => ({
      documentDigest: hash(`file ${n}`),
      algorithm: SEAL_SERVICE_ALGORITHM,
      requestId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    });

    it('limits one key, with Retry-After, and lets it through after the window', async () => {
      const t = setup({ limits: { perKeyPerMinute: 2 }, account: { internal: true } });
      expect((await t.service.sign(request(next(1)))).status).toBe(200);
      expect((await t.service.sign(request(next(2), { address: '198.51.100.9' }))).status).toBe(
        200,
      );
      const answer = await t.service.sign(request(next(3), { address: '192.0.2.44' }));
      expect(answer.status).toBe(429);
      expect(errorOf(answer)).toBe('rate_limited');
      expect(Number(answer.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(Number(answer.headers['retry-after'])).toBeLessThanOrEqual(60);
      expect(t.log).toHaveLength(2);
      t.advance(61_000);
      expect((await t.service.sign(request(next(3)))).status).toBe(200);
    });

    it('limits one address whatever key it sends', async () => {
      const t = setup({ limits: { perAddressPerMinute: 2 } });
      await t.service.sign(request(next(1)));
      await t.service.sign(request(next(2), { authorization: `Bearer ${OTHER_KEY}` }));
      const answer = await t.service.sign(request(next(3)));
      expect(answer.status).toBe(429);
      // Another address is not held back by it.
      expect((await t.service.sign(request(next(3), { address: '198.51.100.9' }))).status).toBe(
        200,
      );
    });

    it('limits callers with no known address together', async () => {
      const t = setup({ limits: { sharedPerMinute: 1 } });
      expect((await t.service.sign(request(next(1), { address: null }))).status).toBe(200);
      expect((await t.service.sign(request(next(2), { address: null }))).status).toBe(429);
    });

    it('stops an address that keeps guessing keys', async () => {
      const t = setup({ limits: { badKeysPer10Minutes: 3 } });
      const guess = () =>
        t.service.sign(request(undefined, { authorization: `Bearer ${OTHER_KEY}` }));
      expect((await guess()).status).toBe(401);
      expect((await guess()).status).toBe(401);
      expect((await guess()).status).toBe(401);
      const answer = await guess();
      expect(answer.status).toBe(429);
      expect(answer.headers['retry-after']).toBeDefined();
      // A caller with a good key from that address still gets its seal.
      expect((await t.service.sign(request())).status).toBe(200);
    });
  });

  describe('503 seal_unavailable', () => {
    it('refuses when the seal key cannot be opened, and charges nothing', async () => {
      const t = setup({
        keyHolder: () => {
          throw new Error('SEAL_P12_PATH is not set');
        },
      });
      const answer = await t.service.sign(request());
      expect(answer.status).toBe(503);
      expect(errorOf(answer)).toBe('seal_unavailable');
      expect(answer.headers['retry-after']).toBe('60');
      expect(messageOf(answer)).toContain('seal pending');
      expect(messageOf(answer)).not.toContain('SEAL_P12_PATH');
      expect(t.log).toHaveLength(0);
      expect(t.accounts.get('acct_1')?.credits).toBe(5);
    });

    it('refuses when signing fails, and charges nothing', async () => {
      const t = setup({
        keyHolder: () =>
          holder({
            sealDocumentDigest: async () => {
              throw new Error('hsm timeout');
            },
          }),
      });
      const answer = await t.service.sign(request());
      expect(answer.status).toBe(503);
      expect(messageOf(answer)).not.toContain('hsm');
      expect(t.log).toHaveLength(0);
      expect(t.accounts.get('acct_1')?.credits).toBe(5);
      expect(t.lines.map((l) => l.message)).toContain('seal signing failed');
    });

    it('refuses when the store fails, without the reason', async () => {
      const t = setup();
      vi.spyOn(t.store, 'account').mockRejectedValue(new Error('connection refused 10.0.0.5'));
      const answer = await t.service.sign(request());
      expect(answer.status).toBe(503);
      expect(JSON.stringify(answer.body)).not.toContain('10.0.0.5');
    });

    it('still lets the same request through once the key is back', async () => {
      let broken = true;
      const t = setup({
        keyHolder: () => {
          if (broken) throw new Error('down');
          return holder();
        },
      });
      expect((await t.service.sign(request())).status).toBe(503);
      broken = false;
      expect((await t.service.sign(request())).status).toBe(200);
      expect(t.accounts.get('acct_1')?.credits).toBe(4);
    });
  });

  describe('accounts that are not billed', () => {
    it('an internal account seals with no verification and no credits, and is never charged', async () => {
      const t = setup({
        account: { internal: true, status: null, credits: 0, organisationName: 'Hrvibe' },
      });
      for (let n = 1; n <= 3; n += 1) {
        const answer = await t.service.sign(
          request({
            documentDigest: hash(`payslip ${n}`),
            algorithm: SEAL_SERVICE_ALGORITHM,
            requestId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
            sealedFor: 'Utazzo World',
          }),
        );
        expect(answer.status).toBe(200);
      }
      expect(t.log.map((entry) => entry.billed)).toEqual([false, false, false]);
      expect(t.accounts.get('acct_1')?.credits).toBe(0);
    });

    it('an internal account keeps its credits if it has any', async () => {
      const t = setup({ account: { internal: true, credits: 7 } });
      await t.service.sign(request());
      expect(t.accounts.get('acct_1')?.credits).toBe(7);
    });

    it('a plan that includes seals needs verification but no credits', async () => {
      const t = setup({ account: { plan: 'cloud', credits: 0 }, includedPlans: ['cloud'] });
      expect((await t.service.sign(request())).status).toBe(200);
      expect(t.log[0]?.billed).toBe(false);

      const unverified = setup({
        account: { plan: 'cloud', status: 'pending' },
        includedPlans: ['cloud'],
      });
      expect((await unverified.service.sign(request())).status).toBe(403);
    });

    it('an internal account still needs a key with the seal scope', async () => {
      const t = setup({ account: { internal: true }, scopes: ['envelopes'] });
      expect((await t.service.sign(request())).status).toBe(403);
    });
  });

  it('logs nothing that came from a document: only digest, account, name and time', async () => {
    const t = setup();
    await t.service.sign(request());
    expect(Object.keys(t.log[0]!).sort()).toEqual([
      'accountId',
      'apiKeyId',
      'billed',
      'certificateSha256',
      'digest',
      'loggedAt',
      'namedCustomer',
      'requestId',
      'sealId',
      'sealedFor',
      'signature',
      'signedAttributes',
      'signedDigest',
    ]);
  });

  it('answers a repeat with the earlier certificate after the seal certificate changed', async () => {
    let current = CERTIFICATE_SHA;
    const t = setup({
      keyHolder: () =>
        holder({
          certificate: async () => ({ chain: [`-----${current}-----`], sha256: current }),
          previous: async () =>
            current === CERTIFICATE_SHA
              ? []
              : [{ pem: '-----OLD-----', sha256: CERTIFICATE_SHA, until: NOW.toISOString() }],
        }),
    });
    await t.service.sign(request());
    current = 'cd'.repeat(32);
    const again = await t.service.sign(request());
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      certificateSha256: CERTIFICATE_SHA,
      certificateChain: ['-----OLD-----'],
    });
  });
});

describe('GET /v1/seal/certificates', () => {
  it('publishes the current certificate and the earlier ones', async () => {
    const previous = [{ pem: '-----OLD-----', sha256: 'ef'.repeat(32), until: NOW.toISOString() }];
    const t = setup({ keyHolder: () => holder({ previous: async () => previous }) });
    const answer = await t.service.certificates();
    expect(answer.status).toBe(200);
    expect(answer.headers['cache-control']).toBe('public, max-age=300');
    expect(answer.body).toEqual({
      current: { pem: '-----LEAF-----\n-----ISSUER-----', sha256: CERTIFICATE_SHA },
      previous,
    });
  });

  it('answers 503 while the key cannot be opened', async () => {
    const t = setup({
      keyHolder: () => {
        throw new Error('no key');
      },
    });
    const answer = await t.service.certificates();
    expect(answer.status).toBe(503);
    expect(errorOf(answer)).toBe('seal_unavailable');
  });
});

describe('the seal log lookup', () => {
  it('finds a seal by the digest of its signed attributes and by nothing else', async () => {
    const t = setup();
    const answer = await t.service.sign(request());
    expect(await t.service.lookup(signedDigestOf(answer.body))).toMatchObject({
      sealedFor: 'Acme Private Limited',
    });
    // Not by the document digest a caller sent.
    expect(await t.service.lookup(DIGEST)).toBeNull();
    expect(await t.service.lookup(hash('never sealed'))).toBeNull();
    expect(await t.service.lookup("' or 1=1 --")).toBeNull();
  });

  it('shows the verified name of the account when a logged name cannot be printed', async () => {
    // Lines logged before names were checked can hold anything: a direction override, a name
    // in letters of another alphabet, a name somebody else is known by.
    for (const logged of [
      'Acme\u202Edtl knaB',
      'Victim B\u0430nk Limited',
      '\u0422\u0410\u0422\u0410',
      'टा\u200Cटा',
      'Acme\u3164',
    ]) {
      const t = setup();
      const answer = await t.service.sign(request());
      const signedDigest = signedDigestOf(answer.body);
      t.log[0]!.sealedFor = logged;
      const found = await t.service.lookup(signedDigest);
      expect(found, logged).toEqual({
        sealId: 'seal_1',
        sealedFor: 'Acme Private Limited',
        sealedAt: NOW.toISOString(),
      });
      // If the account's name cannot be printed either, nothing is said about the seal.
      t.accounts.get('acct_1')!.organisationName = logged;
      expect(await t.service.lookup(signedDigest), logged).toBeNull();
      // Only an approved verification gives a name: one that waits for review, was rejected
      // or is suspended is nobody's verified name.
      for (const status of ['pending', 'rejected', 'suspended', null] as const) {
        const other = setup({ account: { status: 'approved' } });
        const sealed = await other.service.sign(request());
        other.log[0]!.sealedFor = logged;
        other.accounts.get('acct_1')!.status = status;
        expect(await other.service.lookup(signedDigestOf(sealed.body)), `${status}`).toBeNull();
      }
      // And nothing if the account has no verification any more.
      t.accounts.delete('acct_1');
      expect(await t.service.lookup(signedDigest), logged).toBeNull();
    }
    // A logged name that is fine is shown as it was logged, in one form.
    const t = setup();
    const answer = await t.service.sign(request());
    t.log[0]!.sealedFor = '\uFF21cme   Private Limited';
    t.accounts.get('acct_1')!.organisationName = 'Renamed Private Limited';
    expect(await t.service.lookup(signedDigestOf(answer.body))).toMatchObject({
      sealedFor: 'Acme Private Limited',
    });
  });
});
