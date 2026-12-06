import { SignError } from '@codevibe_technology/sign-core';
import {
  createDevSeal,
  p12Signer,
  verify,
  type DevSeal,
  type SealProvider,
} from '@codevibe_technology/sign-pdf';
import { beforeAll, describe, expect, it } from 'vitest';
import { defaultPdfEngine } from './engine';
import type { SignServerOptions } from './options';
import { RETRY_DELAYS_MS, SIGNER_RETRY_MS } from './runtime/jobs';
import { harness, PNG } from './testing/harness';
import { makePdf } from './testing/real-pdf';

/**
 * A server that seals with a key it does not hold: the key is in `remote`, which stands for
 * a signing service somewhere else, and the server knows only the certificate.
 */
describe('sealing with an external signer', () => {
  let pdf: Uint8Array;
  let seal: DevSeal;
  let other: DevSeal;

  beforeAll(async () => {
    pdf = await makePdf(2);
    seal = createDevSeal({ commonName: 'Remote Seal', organization: 'Key Holder' });
    other = createDevSeal({ commonName: 'Some Other Seal' });
  });

  /** The key holder: signs what it is sent, and remembers what that was. */
  function remote(key: DevSeal = seal) {
    const inner = p12Signer({ p12: key.p12, passphrase: key.passphrase });
    const state = { online: true, received: [] as Uint8Array[], chainCalls: 0 };
    const signer: SealProvider = {
      kind: 'remote',
      certificateChain: async () => {
        state.chainCalls += 1;
        throw new Error('the server must use sealer.certificates');
      },
      sign: async (data) => {
        if (!state.online) throw new Error('connect ECONNREFUSED 203.0.113.9:443');
        state.received.push(data);
        return inner.sign(data);
      },
    };
    return { signer, state };
  }

  function server(signer: SealProvider, overrides: Partial<SignServerOptions> = {}) {
    let now = Date.now();
    const h = harness({
      pdf: defaultPdfEngine,
      clock: { now: () => new Date(now) },
      sealer: { signer, certificates: [seal.certificatePem], reason: 'Sealed by test' },
      ...overrides,
    });
    return {
      ...h,
      advance(ms: number) {
        now += ms;
      },
    };
  }

  type Server = ReturnType<typeof server>;

  /** One signer signs; the envelope completes and the seal job runs in the request. */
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
    const fieldId = envelope.fields[0].id;
    const signed = await h.call('POST', `/v1/sign/${h.tokenFor('asha@example.com')}/submit`, {
      body: { consent: true, values: [{ fieldId, value: PNG }] },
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

  it('seals with the signer and sends it the signed attributes, never the document', async () => {
    const { signer, state } = remote();
    const h = server(signer);
    const { sealedKey } = await complete(h);

    const file = await h.files.get(sealedKey);
    expect(file).not.toBeNull();
    const check = await verify(file!, { trust: { certificates: [seal.certificatePem] } });
    expect(check).toMatchObject({ valid: true, signer: { commonName: 'Remote Seal' } });
    expect(check.certificateSha256).toBe(seal.sha256);

    // One signature was asked for, over a few hundred bytes: the signed attributes.
    expect(state.received).toHaveLength(1);
    expect(state.received[0]!.length).toBeLessThan(1024);
    expect(state.received[0]!.length).toBeLessThan(file!.length / 10);
    expect(state.chainCalls).toBe(0);
    expect(completedMails(h)).toHaveLength(1);
  });

  it('verifies what it sealed against the certificate of the signer', async () => {
    const { signer } = remote();
    const h = server(signer);
    const { envelope, documentId } = await complete(h);
    const verification = await h.call(
      'GET',
      `/v1/envelopes/${envelope.id}/documents/${documentId}/verification`,
    );
    expect(verification.json).toMatchObject({
      valid: true,
      reason: null,
      signer: { commonName: 'Remote Seal', organization: 'Key Holder' },
      certificateSha256: seal.sha256,
    });
  });

  it('accepts the chain as DER too', async () => {
    const { signer } = remote();
    const chain = await p12Signer({
      p12: seal.p12,
      passphrase: seal.passphrase,
    }).certificateChain();
    const h = server(signer, { sealer: { signer, certificates: chain } });
    const { sealedKey } = await complete(h);
    const check = await verify((await h.files.get(sealedKey))!, {
      trust: { fingerprints: [seal.sha256] },
    });
    expect(check.valid).toBe(true);
  });

  it('stores no file while the signer cannot be reached, and seals once it can', async () => {
    const { signer, state } = remote();
    state.online = false;
    const h = server(signer);
    const { sealedKey, sealed } = await complete(h);

    expect(await h.files.get(sealedKey)).toBeNull();
    expect((await sealed()).status).toBe(409);
    expect(completedMails(h)).toHaveLength(0);
    expect(h.logs).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        message: 'job failed, will retry',
        meta: expect.objectContaining({ kind: 'seal' }),
      }),
    );

    h.advance(RETRY_DELAYS_MS[0]!);
    await h.server.tick();
    expect(await h.files.get(sealedKey)).toBeNull();

    state.online = true;
    h.advance(RETRY_DELAYS_MS[1]!);
    await h.server.tick();
    const file = await h.files.get(sealedKey);
    expect((await verify(file!, { trust: { fingerprints: [seal.sha256] } })).valid).toBe(true);
    expect((await sealed()).status).toBe(200);
    expect(completedMails(h)).toHaveLength(1);
  });

  it('never gives up on a seal that waits for its signer', async () => {
    const { signer, state } = remote();
    state.online = false;
    const h = server(signer);
    const { sealedKey } = await complete(h);

    // Twice as many failures as a job is normally allowed, each at most an hour apart.
    for (let attempt = 0; attempt < (RETRY_DELAYS_MS.length + 1) * 2; attempt += 1) {
      h.advance(SIGNER_RETRY_MS);
      const { jobs, failedJobs } = await h.server.tick();
      expect({ attempt, jobs, failedJobs }).toEqual({ attempt, jobs: 1, failedJobs: 1 });
    }
    expect(h.logs.some((l) => l.message === 'job failed for the last time')).toBe(false);
    expect(await h.files.get(sealedKey)).toBeNull();

    state.online = true;
    h.advance(SIGNER_RETRY_MS);
    await h.server.tick();
    expect(await h.files.get(sealedKey)).not.toBeNull();
    expect(completedMails(h)).toHaveLength(1);
  });

  it('gives up as usual when the signer itself refuses with a SignError', async () => {
    const refusing: SealProvider = {
      kind: 'remote',
      certificateChain: async () => [],
      sign: async () => {
        throw new SignError('SEAL_FAILED', 'This key may not seal any more.', {
          option: 'signer',
          reason: 'revoked',
        });
      },
    };
    const h = server(refusing);
    const { sealedKey } = await complete(h);
    for (const delay of RETRY_DELAYS_MS) {
      h.advance(delay);
      await h.server.tick();
    }
    expect(h.logs).toContainEqual(
      expect.objectContaining({ level: 'error', message: 'job failed for the last time' }),
    );
    h.advance(24 * 60 * 60_000);
    expect((await h.server.tick()).jobs).toBe(0);
    expect(await h.files.get(sealedKey)).toBeNull();
  });

  it('stores nothing when the signer answers with another key', async () => {
    const { signer } = remote(other);
    const h = server(signer);
    const { sealedKey, sealed } = await complete(h);
    expect(await h.files.get(sealedKey)).toBeNull();
    expect((await sealed()).status).toBe(409);
    expect(h.logs).toContainEqual(
      expect.objectContaining({
        message: 'job failed, will retry',
        meta: expect.objectContaining({
          error: 'The signer returned a signature that the seal certificate did not make.',
        }),
      }),
    );
  });

  it('keeps earlier certificates trusted next to the signer', async () => {
    const { signer } = remote();
    const h = server(signer, {
      sealer: {
        signer,
        certificates: [seal.certificatePem],
        trust: { certificates: [other.certificatePem] },
      },
    });
    const { envelope, documentId, sealedKey } = await complete(h);
    // A file sealed with the earlier key, put where the sealed file is, still verifies.
    const earlier = await defaultPdfEngine.seal(await makePdf(1), {
      p12: other.p12,
      passphrase: other.passphrase,
      reason: 'Earlier seal',
      location: '',
      signingTime: new Date(),
    });
    await h.files.put(sealedKey, earlier, 'application/pdf');
    const verification = await h.call(
      'GET',
      `/v1/envelopes/${envelope.id}/documents/${documentId}/verification`,
    );
    expect(verification.json.certificateSha256).toBe(other.sha256);
  });

  describe('start-up', () => {
    const signer: SealProvider = {
      kind: 'remote',
      certificateChain: async () => [],
      sign: async () => new Uint8Array(0),
    };
    const start = (sealer: unknown) => () =>
      server(signer, { sealer: sealer as SignServerOptions['sealer'] });

    it('refuses a key file and a signer together', () => {
      expect(
        start({
          p12: new Uint8Array([1]),
          passphrase: 'x',
          signer,
          certificates: ['unused'],
        }),
      ).toThrow('sealer needs either p12 and passphrase, or signer and certificates');
    });

    it('refuses a sealer with neither', () => {
      expect(start({ reason: 'none' })).toThrow(
        'sealer needs either p12 and passphrase, or signer and certificates',
      );
    });

    it('refuses a signer without its certificate', () => {
      expect(start({ signer })).toThrow(/sealer\.certificates/);
      expect(start({ signer, certificates: [] })).toThrow(/sealer\.certificates/);
      expect(start({ signer, certificates: ['not a certificate'] })).toThrow(
        'sealer.certificates holds something that is not a certificate',
      );
    });

    it('checks the chain like a key file: an expired certificate stops the server', () => {
      const expired = createDevSeal({
        days: 1,
        notBefore: new Date(Date.now() - 3 * 24 * 60 * 60_000),
      });
      expect(start({ signer, certificates: [expired.certificatePem] })).toThrow(SignError);
    });
  });
});
