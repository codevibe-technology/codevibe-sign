import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  memoryFileStore,
  memoryRateLimiter,
  migrate as migrateSignServer,
  SEAL_SERVICE_ALGORITHM,
} from '@codevibe_technology/sign-server';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BillingDetails } from '@/lib/billing/details';
import { createApiKey, resolveApiKey, revokeApiKey } from '@/server/api-keys';
import { billingConfig } from '@/server/billing/config';
import { saveBillingDetails } from '@/server/billing/details';
import { confirmCheckout, registerFulfilment, type BillingDeps } from '@/server/billing/orders';
import type { RazorpayClient, RazorpayPayment } from '@/server/billing/razorpay';
import { appMigrations } from '@/server/db/migrations';
import { AppError } from '@/server/errors';
import { migrateAll } from '@/server/migrate';
import {
  decideSealVerification,
  grantSealCreditsByOperator,
  listSealAccounts,
  SealAdminError,
  sealUsageByDay,
  setSealInternal,
} from '@/server/seal/admin';
import { createSealAdminApi } from '@/server/seal/admin-http';
import { grantSealCredits, sealCreditBalance, sealCreditHistory } from '@/server/seal/credits';
import {
  createSealCreditsOrder,
  fulfilSealCredits,
  voidTestSealCredits,
} from '@/server/seal/orders';
import { createSealService, type SealKeyHolder } from '@/server/seal/service';
import { postgresSealStore } from '@/server/seal/store';
import { getSealVerification, sealUsage, submitSealVerification } from '@/server/seal/verification';
import { acceptTransfer, startTransfer, transferHistory } from '@/server/transfers';
import { createWorkspace } from '@/server/workspaces';

const url = process.env.DATABASE_URL;
const KEY_SECRET = 'key-secret-for-tests';
const NOW = new Date('2026-12-05T10:00:00Z');
const CERTIFICATE_SHA = 'ab'.repeat(32);
const ADMIN_TOKEN = 'seal-admin-token-for-tests-0123456789abcdef';

const ENV = {
  RAZORPAY_KEY_ID: 'rzp_test_TESTKEY123',
  RAZORPAY_KEY_SECRET: KEY_SECRET,
  INVOICE_SELLER_NAME: 'Codevibe Technology Private Limited',
  INVOICE_SELLER_GSTIN: '06AANCC6406C1ZX',
  INVOICE_SELLER_ADDRESS: 'SAS Tower, Medicity, Gurugram, Haryana 122001',
  SEAL_PRICE_INR: '4',
  SEAL_CREDIT_PACKS: '100,500',
};

const BUYER: BillingDetails = {
  legalName: 'Acme Traders Private Limited',
  gstin: '06AANCC6406C1ZX',
  addressLine1: '12 MG Road',
  addressLine2: null,
  city: 'Gurugram',
  pin: '122001',
  stateCode: '06',
  email: 'accounts@acme.example',
};

const DETAILS = {
  organisationName: 'Acme Traders Private Limited',
  taxIdKind: 'gstin' as const,
  taxId: '06AANCC6406C1ZX',
  contactName: 'Asha Rao',
  contactEmail: 'asha@acme.example',
  contactPhone: null,
};

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/** A key holder that signs nothing real: the store is what these tests are about. */
const holder: SealKeyHolder = {
  certificate: async () => ({ chain: ['-----LEAF-----'], sha256: CERTIFICATE_SHA }),
  previous: async () => [],
  sealDocumentDigest: async (digest, at) => ({
    signedAttributes: Buffer.concat([Buffer.from(`attributes at ${at.toISOString()}:`), digest]),
    signature: Buffer.concat([Buffer.from('signed:'), Buffer.from(digest)]),
  }),
};

function fakeRazorpay() {
  const orders = new Map<string, number>();
  const payments = new Map<string, RazorpayPayment>();
  let counter = 0;
  const client: RazorpayClient = {
    async createOrder(input) {
      const id = `order_${String(++counter).padStart(8, '0')}${randomUUID().slice(0, 6)}`;
      orders.set(id, input.amountPaise);
      return { id, amount: input.amountPaise, currency: 'INR', status: 'created' };
    },
    async fetchPayment(id) {
      const payment = payments.get(id);
      if (!payment) throw new Error('no such payment');
      return { ...payment };
    },
    async capturePayment(id) {
      const payment = payments.get(id);
      if (!payment) throw new Error('cannot capture');
      payment.status = 'captured';
      return { ...payment };
    },
  };
  return {
    client,
    pay(orderId: string): RazorpayPayment {
      const payment: RazorpayPayment = {
        id: `pay_${randomUUID().replaceAll('-', '').slice(0, 14)}`,
        orderId,
        amount: orders.get(orderId) ?? 0,
        currency: 'INR',
        status: 'captured',
      };
      payments.set(payment.id, payment);
      return payment;
    },
  };
}

describe.skipIf(!url)('the seal service against PostgreSQL', () => {
  const schema = `web_seal_test_${process.pid}_${Date.now()}`;
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let razorpay: ReturnType<typeof fakeRazorpay>;
  let deps: BillingDeps;
  /** How far the services of a test have moved the clock by waiting, and each wait. */
  let waited = 0;
  let waits: number[] = [];

  async function account(name = 'Asha') {
    const id = randomUUID();
    const email = `${name.toLowerCase()}-${id.slice(0, 6)}@example.com`;
    await sql`insert into auth_users (id, name, email) values (${id}, ${name}, ${email})`;
    const ws = await createWorkspace(
      sql,
      { name: 'Acme', userId: id },
      { mode: 'hosted', freeOverrides: {} },
    );
    const key = await createApiKey(sql, {
      workspaceId: ws.id,
      name: 'Seal',
      createdBy: id,
      scopes: ['seal'],
    });
    return { ...ws, owner: { id, email }, key };
  }

  const service = (
    overrides: {
      includedPlans?: readonly ('free' | 'cloud' | 'unlimited')[];
      stuckClock?: boolean;
    } = {},
  ) =>
    createSealService({
      store: postgresSealStore(sql),
      keyHolder: () => holder,
      limiter: memoryRateLimiter(),
      now: () => new Date(NOW.getTime() + waited),
      newSealId: () => `seal_${randomUUID().replaceAll('-', '')}`,
      includedPlans: () => overrides.includedPlans ?? [],
      // Waiting for the next second is the clock moving on; no test sleeps.
      wait: async (ms) => {
        waits.push(ms);
        if (!overrides.stuckClock) waited += ms;
      },
    });

  const ask = (
    key: string,
    body: { digest?: string; requestId?: string; sealedFor?: string } = {},
    seals = service(),
  ) =>
    seals.sign({
      authorization: `Bearer ${key}`,
      address: '203.0.113.7',
      contentType: 'application/json',
      body: JSON.stringify({
        documentDigest: body.digest ?? hash(randomUUID()),
        algorithm: SEAL_SERVICE_ALGORITHM,
        requestId: body.requestId ?? randomUUID(),
        ...(body.sealedFor ? { sealedFor: body.sealedFor } : {}),
      }),
    });

  const errorOf = (answer: { body: unknown }) => (answer.body as { error?: string }).error;

  async function approved(credits = 0) {
    const acct = await account();
    await submitSealVerification(sql, {
      accountId: acct.accountId,
      userId: acct.owner.id,
      details: DETAILS,
    });
    await decideSealVerification(sql, {
      target: acct.accountId,
      decision: 'approve',
      decidedBy: 'ops@codevibe.example',
    });
    if (credits > 0) {
      await grantSealCredits(sql, {
        accountId: acct.accountId,
        credits,
        ref: `test_${randomUUID()}`,
      });
    }
    return acct;
  }

  beforeAll(async () => {
    admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create schema ${schema}`);
    sql = postgres(url!, { max: 12, onnotice: () => {}, connection: { search_path: schema } });
    expect(await migrateAll(sql)).toContain('app/0027_seal_service_repair');
  });

  beforeEach(() => {
    waited = 0;
    waits = [];
    razorpay = fakeRazorpay();
    registerFulfilment('seal_credits', fulfilSealCredits);
    deps = {
      config: billingConfig(ENV),
      razorpay: razorpay.client,
      files: memoryFileStore(),
      mailer: { async send() {} },
      now: () => NOW,
    };
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop schema ${schema} cascade`);
    await admin?.end();
  });

  describe('API key scopes', () => {
    it('gives a key made without scopes the envelope API only', async () => {
      const acct = await account();
      const plain = await createApiKey(sql, {
        workspaceId: acct.id,
        name: 'Old style',
        createdBy: acct.owner.id,
      });
      expect(plain.scopes).toEqual(['envelopes']);
      expect((await resolveApiKey(sql, plain.key))?.scopes).toEqual(['envelopes']);
      expect((await resolveApiKey(sql, acct.key.key))?.scopes).toEqual(['seal']);
      const [row] = await sql<{ scopes: string[] }[]>`
        insert into app_api_keys (id, workspace_id, name, key_hash, prefix, created_by)
        values (${`key_${randomUUID()}`}, ${acct.id}, 'Before scopes', ${hash(randomUUID())},
          'cvs_before', ${acct.owner.id})
        returning scopes`;
      expect(row?.scopes).toEqual(['envelopes']);
    });

    it('refuses a key without the seal scope and a revoked key', async () => {
      const acct = await approved(3);
      const plain = await createApiKey(sql, {
        workspaceId: acct.id,
        name: 'Envelopes',
        createdBy: acct.owner.id,
      });
      const refused = await ask(plain.key);
      expect(refused.status).toBe(403);
      expect(errorOf(refused)).toBe('scope_missing');

      expect((await ask(acct.key.key)).status).toBe(200);
      await revokeApiKey(sql, acct.id, acct.key.id);
      const revoked = await ask(acct.key.key);
      expect(revoked.status).toBe(401);
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(2);
    });
  });

  describe('verification', () => {
    it('walks from nothing to approved, and only then seals', async () => {
      const acct = await account();
      expect(await getSealVerification(sql, acct.accountId)).toBeNull();
      expect(errorOf(await ask(acct.key.key))).toBe('not_verified');

      const sent = await submitSealVerification(sql, {
        accountId: acct.accountId,
        userId: acct.owner.id,
        details: DETAILS,
      });
      expect(sent).toMatchObject({ status: 'pending', organisationName: DETAILS.organisationName });
      expect(errorOf(await ask(acct.key.key))).toBe('not_verified');

      // Rejecting needs a note, and a rejected request can be sent again.
      await expect(
        decideSealVerification(sql, { target: acct.slug, decision: 'reject', decidedBy: 'ops' }),
      ).rejects.toBeInstanceOf(SealAdminError);
      await decideSealVerification(sql, {
        target: acct.slug,
        decision: 'reject',
        decidedBy: 'ops',
        note: 'The GSTIN belongs to another company',
      });
      expect(await getSealVerification(sql, acct.accountId)).toMatchObject({
        status: 'rejected',
        decisionNote: 'The GSTIN belongs to another company',
      });
      expect(errorOf(await ask(acct.key.key))).toBe('not_verified');
      await submitSealVerification(sql, {
        accountId: acct.accountId,
        userId: acct.owner.id,
        details: { ...DETAILS, organisationName: 'Acme Traders' },
      });
      expect(
        (await listSealAccounts(sql, { status: 'pending' })).map((a) => a.accountId),
      ).toContain(acct.accountId);

      // By the owner's email this time.
      const decided = await decideSealVerification(sql, {
        target: acct.owner.email,
        decision: 'approve',
        decidedBy: 'ops',
      });
      expect(decided).toEqual({ accountId: acct.accountId, from: 'pending', to: 'approved' });
      // Verified but without credits: payment is what is missing now.
      const unpaid = await ask(acct.key.key);
      expect(unpaid.status).toBe(402);
      expect(errorOf(unpaid)).toBe('payment_required');

      // Approved details cannot be changed by the account.
      await expect(
        submitSealVerification(sql, {
          accountId: acct.accountId,
          userId: acct.owner.id,
          details: { ...DETAILS, organisationName: 'Somebody Else' },
        }),
      ).rejects.toBeInstanceOf(AppError);
    });

    it('suspends and reinstates', async () => {
      const acct = await approved(5);
      expect((await ask(acct.key.key)).status).toBe(200);
      await decideSealVerification(sql, {
        target: acct.accountId,
        decision: 'suspend',
        decidedBy: 'ops',
        note: 'Chargeback under review',
      });
      const refused = await ask(acct.key.key);
      expect(refused.status).toBe(403);
      expect(errorOf(refused)).toBe('suspended');
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(4);
      await expect(
        decideSealVerification(sql, {
          target: acct.accountId,
          decision: 'approve',
          decidedBy: 'ops',
        }),
      ).rejects.toMatchObject({ code: 'conflict' });
      await decideSealVerification(sql, {
        target: acct.accountId,
        decision: 'reinstate',
        decidedBy: 'ops',
      });
      expect((await ask(acct.key.key)).status).toBe(200);
    });

    it('refuses to decide for an account that is not there or never asked', async () => {
      await expect(
        decideSealVerification(sql, {
          target: 'acct_missing',
          decision: 'approve',
          decidedBy: 'ops',
        }),
      ).rejects.toMatchObject({ code: 'not_found' });
      const acct = await account();
      await expect(
        decideSealVerification(sql, {
          target: acct.accountId,
          decision: 'approve',
          decidedBy: 'ops',
        }),
      ).rejects.toMatchObject({ code: 'not_found' });
    });
  });

  describe('sealing', () => {
    it('logs the seal and takes one credit in one step', async () => {
      const acct = await approved(2);
      const digest = hash('the bytes of a document');
      const requestId = randomUUID();
      // The attack first: an ordinary verified account names somebody else. Refused, with
      // nothing logged and nothing charged.
      const forged = await ask(acct.key.key, {
        digest,
        requestId,
        sealedFor: 'Victim Bank Limited',
      });
      expect(forged.status).toBe(400);
      expect(
        await sql`select 1 from app_seal_log where account_id = ${acct.accountId}`,
      ).toHaveLength(0);
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(2);

      const answer = await ask(acct.key.key, { digest, requestId });
      expect(answer.status).toBe(200);
      const signedAttributes = (answer.body as { signedAttributes: string }).signedAttributes;
      const signedDigest = createHash('sha256')
        .update(Buffer.from(signedAttributes, 'base64'))
        .digest('hex');
      expect(answer.body).toMatchObject({
        requestId,
        documentDigest: digest,
        certificateSha256: CERTIFICATE_SHA,
        loggedAt: NOW.toISOString(),
      });
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(1);

      const rows = await sql`select * from app_seal_log where account_id = ${acct.accountId}`;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        document_digest: digest,
        // "digest" is what it always was: the SHA-256 the signature was made over.
        digest: signedDigest,
        signed_attributes: signedAttributes,
        sealed_for: DETAILS.organisationName,
        named_customer: null,
        api_key_id: acct.key.id,
        billed: true,
      });
      // Nothing of a document is kept: these are all the columns there are.
      expect(Object.keys(rows[0]!).sort()).toEqual([
        'account_id',
        'api_key_id',
        'billed',
        'certificate_sha256',
        'digest',
        'document_digest',
        'id',
        'logged_at',
        'named_customer',
        'request_id',
        'sealed_for',
        'signature',
        'signed_attributes',
      ]);
      const history = await sealCreditHistory(sql, acct.accountId);
      expect(history.filter((entry) => entry.kind === 'consume')).toHaveLength(1);

      // Found by the digest of the signed attributes, as the verify page reads it from a
      // file; the document digest a caller sent finds nothing.
      expect(await service().lookup(signedDigest)).toEqual({
        sealId: (answer.body as { sealId: string }).sealId,
        sealedFor: DETAILS.organisationName,
        sealedAt: NOW.toISOString(),
      });
      expect(await service().lookup(digest)).toBeNull();
      expect(await service().lookup(hash('never sealed'))).toBeNull();

      // A line whose logged name cannot be printed, as one from before names were checked
      // could be: the verify page shows the verified name of the account in its place.
      await sql`update app_seal_log set sealed_for = ${'Victim B\u0430nk\u202E Limited'}
        where digest = ${signedDigest}`;
      expect(await service().lookup(signedDigest)).toEqual({
        sealId: (answer.body as { sealId: string }).sealId,
        sealedFor: DETAILS.organisationName,
        sealedAt: NOW.toISOString(),
      });
      // Only while the verification is approved. A suspended account's name is not shown in
      // place of the logged one; nothing is said about the seal then.
      await decideSealVerification(sql, {
        target: acct.accountId,
        decision: 'suspend',
        decidedBy: 'ops@codevibe.example',
        note: 'test',
      });
      expect(await service().lookup(signedDigest)).toBeNull();
      await decideSealVerification(sql, {
        target: acct.accountId,
        decision: 'reinstate',
        decidedBy: 'ops@codevibe.example',
      });
      expect(await service().lookup(signedDigest)).toMatchObject({
        sealedFor: DETAILS.organisationName,
      });
      await sql`update app_seal_log set sealed_for = ${DETAILS.organisationName}
        where digest = ${signedDigest}`;
      expect(await sealUsage(sql, acct.accountId)).toMatchObject({ total: 1 });
    });

    it('answers a repeat the same way and charges once; another digest is a replay', async () => {
      const acct = await approved(3);
      const digest = hash('one file');
      const requestId = randomUUID();
      const first = await ask(acct.key.key, { digest, requestId });
      const second = await ask(acct.key.key, { digest, requestId });
      expect(second.status).toBe(200);
      expect(second.body).toEqual(first.body);
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(2);

      const replay = await ask(acct.key.key, { digest: hash('another file'), requestId });
      expect(replay.status).toBe(409);
      expect(errorOf(replay)).toBe('replay');
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(2);
    });

    it('charges once when the same request arrives many times at once', async () => {
      const acct = await approved(5);
      const digest = hash('raced file');
      const requestId = randomUUID();
      const answers = await Promise.all(
        Array.from({ length: 6 }, () => ask(acct.key.key, { digest, requestId })),
      );
      expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200, 200, 200]);
      expect(new Set(answers.map((a) => (a.body as { sealId: string }).sealId)).size).toBe(1);
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(4);
    });

    it('never goes below zero when many requests race for the last credits', async () => {
      const acct = await approved(2);
      const answers = await Promise.all(Array.from({ length: 6 }, () => ask(acct.key.key)));
      const statuses = answers.map((a) => a.status).sort();
      expect(statuses).toEqual([200, 200, 402, 402, 402, 402]);
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(0);
      const [logged] = await sql<{ count: number }[]>`
        select count(*)::int as count from app_seal_log where account_id = ${acct.accountId}`;
      expect(logged?.count).toBe(2);
    });

    it('logs each set of signed attributes once, and seals the second a second later', async () => {
      const a = await approved(1);
      const b = await approved(1);
      const digest = hash('one digest, two accounts, the same second');
      const first = await ask(a.key.key, { digest });
      // The second account is not turned away: the service waits for the next second.
      const second = await ask(b.key.key, { digest });
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(waits).toEqual([1005]);
      expect(await sealCreditBalance(sql, b.accountId)).toBe(0);
      const rows = await sql<{ account_id: string; digest: string; logged_at: Date }[]>`
        select account_id, digest, logged_at from app_seal_log
        where document_digest = ${digest} order by logged_at`;
      expect(rows.map((row) => row.account_id)).toEqual([a.accountId, b.accountId]);
      expect(new Set(rows.map((row) => row.digest)).size).toBe(2);
      expect(rows[1]!.logged_at.getTime() - rows[0]!.logged_at.getTime()).toBe(1005);
    });

    it('gives up after three tries on a clock that does not move, and charges nothing', async () => {
      const a = await approved(1);
      const b = await approved(1);
      const digest = hash('one digest, a second that never ends');
      const stuck = service({ stuckClock: true });
      expect((await ask(a.key.key, { digest }, stuck)).status).toBe(200);
      const second = await ask(b.key.key, { digest }, stuck);
      expect(second.status).toBe(503);
      expect(second.headers['retry-after']).toBe('2');
      expect(waits).toHaveLength(2);
      expect(await sealCreditBalance(sql, b.accountId)).toBe(1);
      expect(await sql`select 1 from app_seal_log where document_digest = ${digest}`).toHaveLength(
        1,
      );
    });

    it('seals once each when two accounts send the same digest at the very same time', async () => {
      const a = await approved(1);
      const b = await approved(1);
      const digest = hash('one digest, two accounts, at once');
      const answers = await Promise.all([ask(a.key.key, { digest }), ask(b.key.key, { digest })]);
      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
      const rows = await sql<{ digest: string }[]>`
        select digest from app_seal_log where document_digest = ${digest}`;
      expect(new Set(rows.map((row) => row.digest)).size).toBe(2);
    });

    it('keeps request ids apart per account', async () => {
      const a = await approved(1);
      const b = await approved(1);
      const requestId = randomUUID();
      expect((await ask(a.key.key, { requestId, digest: hash('a') })).status).toBe(200);
      expect((await ask(b.key.key, { requestId, digest: hash('b') })).status).toBe(200);
    });

    it('seals for a plan that includes seals without taking credits', async () => {
      const acct = await approved(0);
      const included = service({ includedPlans: ['free'] });
      expect((await ask(acct.key.key, {}, included)).status).toBe(200);
      const [row] = await sql<{ billed: boolean }[]>`
        select billed from app_seal_log where account_id = ${acct.accountId}`;
      expect(row?.billed).toBe(false);
    });
  });

  describe('who holds a seal key', () => {
    const member = async (workspaceId: string, role: string, name: string) => {
      const id = randomUUID();
      const email = `${name.toLowerCase()}-${id.slice(0, 6)}@example.com`;
      await sql`insert into auth_users (id, name, email) values (${id}, ${name}, ${email})`;
      await sql`insert into app_members (workspace_id, user_id, role)
        values (${workspaceId}, ${id}, ${role})`;
      return { id, email, name };
    };

    it('lets only the owner of the account create a key with the seal scope', async () => {
      const acct = await approved(1);
      const admin = await member(acct.id, 'admin', 'Admin');
      for (const scopes of [['seal'], ['envelopes', 'seal']] as const) {
        const refused = await createApiKey(sql, {
          workspaceId: acct.id,
          name: 'Not mine to make',
          createdBy: admin.id,
          scopes: [...scopes],
        }).then(
          () => null,
          (err: unknown) => err,
        );
        expect(refused).toBeInstanceOf(AppError);
        expect(refused).toMatchObject({ code: 'FORBIDDEN', field: 'scopes' });
        expect((refused as AppError).message).toContain('owner of the account');
      }
      const [count] = await sql<{ n: number }[]>`
        select count(*)::int as n from app_api_keys where workspace_id = ${acct.id}`;
      expect(count?.n).toBe(1);
      // An admin still creates keys for the envelope API.
      const plain = await createApiKey(sql, {
        workspaceId: acct.id,
        name: 'Envelopes',
        createdBy: admin.id,
      });
      expect(plain.scopes).toEqual(['envelopes']);
    });

    it('revokes the seal keys of a workspace when it moves to another account', async () => {
      // The attack: a seal key is made in a workspace, and the workspace is then transferred
      // to someone whose account is verified and has credits. The key, still in the hands
      // of the old owner, would seal under the new owner's name and spend their credits.
      const attacker = await approved(1);
      const hosted = { mode: 'hosted' as const, freeOverrides: {} };
      const victimUser = await member(attacker.id, 'member', 'Victim');
      const victimWs = await createWorkspace(
        sql,
        { name: 'Victim Bank', userId: victimUser.id, plan: 'cloud' },
        hosted,
      );
      await submitSealVerification(sql, {
        accountId: victimWs.accountId,
        userId: victimUser.id,
        details: { ...DETAILS, organisationName: 'Victim Bank Limited' },
      });
      await decideSealVerification(sql, {
        target: victimWs.accountId,
        decision: 'approve',
        decidedBy: 'ops@codevibe.example',
      });
      await grantSealCredits(sql, {
        accountId: victimWs.accountId,
        credits: 5,
        ref: `test_${randomUUID()}`,
      });
      const both = await createApiKey(sql, {
        workspaceId: attacker.id,
        name: 'Both scopes',
        createdBy: attacker.owner.id,
        scopes: ['envelopes', 'seal'],
      });
      const envelopesOnly = await createApiKey(sql, {
        workspaceId: attacker.id,
        name: 'CI',
        createdBy: attacker.owner.id,
      });
      expect((await ask(attacker.key.key)).status).toBe(200);

      const offer = await startTransfer(
        sql,
        {
          workspaceId: attacker.id,
          actor: { userId: attacker.owner.id, role: 'owner' },
          email: victimUser.email,
          previousOwnerStays: true,
          now: NOW,
        },
        hosted,
      );
      const outcome = await acceptTransfer(
        sql,
        { transferId: offer.id, user: victimUser, confirmedBy: 'password', now: NOW },
        hosted,
      );
      expect(outcome.accountId).toBe(victimWs.accountId);
      // The new owner is told, and the audit log has it.
      expect(outcome.sealKeysRevoked).toBe(2);
      const history = await transferHistory(sql, attacker.id, new Date(NOW.getTime() + 1000));
      expect(history[0]).toMatchObject({
        action: 'workspace.transfer_accepted',
        data: { sealKeysRevoked: 2 },
      });

      // The keys the old owner still holds do nothing any more.
      for (const key of [attacker.key.key, both.key]) {
        const after = await ask(key);
        expect(after.status).toBe(401);
        expect(await resolveApiKey(sql, key)).toBeNull();
      }
      expect(await sealCreditBalance(sql, victimWs.accountId)).toBe(5);
      expect(
        await sql`select 1 from app_seal_log where account_id = ${victimWs.accountId}`,
      ).toHaveLength(0);
      // A key for the envelope API only stays with the workspace, as before.
      expect((await resolveApiKey(sql, envelopesOnly.key))?.scopes).toEqual(['envelopes']);

      // The new owner, who owns the account now, makes a seal key of their own.
      const fresh = await createApiKey(sql, {
        workspaceId: attacker.id,
        name: 'Seal',
        createdBy: victimUser.id,
        scopes: ['seal'],
      });
      expect((await ask(fresh.key)).status).toBe(200);
      expect(await sealCreditBalance(sql, victimWs.accountId)).toBe(4);
      // The previous owner, now an admin of the workspace, cannot.
      await expect(
        createApiKey(sql, {
          workspaceId: attacker.id,
          name: 'Back door',
          createdBy: attacker.owner.id,
          scopes: ['seal'],
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
    it('lets no seal key made while a transfer is being accepted outlive it', async () => {
      // The attack: the old owner creates seal keys at the very moment the recipient accepts.
      // A key whose owner check ran before the workspace moved, and whose insert landed after
      // the transfer revoked the seal keys, would stay live in the new owner's account.
      const hosted = { mode: 'hosted' as const, freeOverrides: {} };
      for (let round = 0; round < 5; round += 1) {
        const attacker = await approved(1);
        const victimUser = await member(attacker.id, 'member', 'Victim');
        const victimWs = await createWorkspace(
          sql,
          { name: 'Victim Bank', userId: victimUser.id, plan: 'cloud' },
          hosted,
        );
        await submitSealVerification(sql, {
          accountId: victimWs.accountId,
          userId: victimUser.id,
          details: { ...DETAILS, organisationName: 'Victim Bank Limited' },
        });
        await decideSealVerification(sql, {
          target: victimWs.accountId,
          decision: 'approve',
          decidedBy: 'ops@codevibe.example',
        });
        await grantSealCredits(sql, {
          accountId: victimWs.accountId,
          credits: 5,
          ref: `test_${randomUUID()}`,
        });
        const offer = await startTransfer(
          sql,
          {
            workspaceId: attacker.id,
            actor: { userId: attacker.owner.id, role: 'owner' },
            email: victimUser.email,
            previousOwnerStays: true,
            now: NOW,
          },
          hosted,
        );
        const made: string[] = [];
        const tries = Array.from({ length: 12 }, (_, index) =>
          new Promise((resolve) => setTimeout(resolve, index * 2)).then(() =>
            createApiKey(sql, {
              workspaceId: attacker.id,
              name: `race ${index}`,
              createdBy: attacker.owner.id,
              scopes: ['seal'],
            }).then(
              (created) => void made.push(created.key),
              () => undefined,
            ),
          ),
        );
        const [outcome] = await Promise.all([
          acceptTransfer(
            sql,
            { transferId: offer.id, user: victimUser, confirmedBy: 'password', now: NOW },
            hosted,
          ),
          ...tries,
        ]);
        expect(outcome.accountId).toBe(victimWs.accountId);
        // Every seal key of the workspace is revoked, whenever it was made.
        const live = await sql`
          select id from app_api_keys
          where workspace_id = ${attacker.id} and revoked_at is null and 'seal' = any (scopes)`;
        expect(live).toHaveLength(0);
        // The keys made before the transfer were counted when it revoked them.
        expect(outcome.sealKeysRevoked).toBe(made.length + 1);
        for (const key of [attacker.key.key, ...made]) {
          expect((await ask(key)).status).toBe(401);
        }
        expect(await sealCreditBalance(sql, victimWs.accountId)).toBe(5);
        expect(
          await sql`select 1 from app_seal_log where account_id = ${victimWs.accountId}`,
        ).toHaveLength(0);
      }
    }, 60_000);
  });

  describe('migration 0026', () => {
    it('adds columns only: a view on the seal log and the release before keep working', async () => {
      const old = `web_seal_upgrade_${process.pid}_${Date.now()}`;
      await admin.unsafe(`create schema ${old}`);
      const db = postgres(url!, { max: 2, onnotice: () => {}, connection: { search_path: old } });
      try {
        // A database as the release before left it: everything up to 0025.
        await migrateSignServer(db);
        await db`create table app_migrations (
          name text primary key, applied_at timestamptz not null default now())`;
        const at = appMigrations.findIndex((m) => m.name === '0026_seal_service_attributes');
        expect(at).toBeGreaterThan(0);
        for (const migration of appMigrations.slice(0, at)) {
          await db.unsafe(migration.sql);
          await db`insert into app_migrations (name) values (${migration.name})`;
        }
        const userId = randomUUID();
        await db`insert into auth_users (id, name, email)
          values (${userId}, 'Old', ${`old-${userId.slice(0, 6)}@example.com`})`;
        const ws = await createWorkspace(
          db,
          { name: 'Old', userId },
          { mode: 'hosted', freeOverrides: {} },
        );
        // What the release before wrote: the columns of its insert. Two accounts could
        // log the same digest then, so the old rows hold duplicates.
        const oldInsert = (digest: string, sealedFor: string) => db`
          insert into app_seal_log (id, account_id, request_id, digest, sealed_for,
            certificate_sha256, signature, billed, logged_at)
          values (${`seal_${randomUUID()}`}, ${ws.accountId}, ${randomUUID()}, ${digest},
            ${sealedFor}, ${CERTIFICATE_SHA}, 'AAAA', true, ${NOW})`;
        const legacy = hash('attributes a caller built');
        await oldInsert(legacy, 'Acme');
        await oldInsert(legacy, 'Somebody Else');
        // The private admin dashboard reads the log through views like these.
        await db.unsafe(`
          create view admin_seal_log as
            select id, account_id, digest, sealed_for, logged_at from app_seal_log;
          create view admin_seal_log_all as select * from app_seal_log;`);

        // The upgrade runs with the views in place.
        expect(await migrateAll(db)).toContain('app/0026_seal_service_attributes');

        // The views still answer, with the columns they had.
        const viewed = await db`select * from admin_seal_log order by sealed_for`;
        expect(viewed.map((row) => [row.digest, row.sealed_for])).toEqual([
          [legacy, 'Acme'],
          [legacy, 'Somebody Else'],
        ]);
        expect(Object.keys((await db`select * from admin_seal_log_all limit 1`)[0]!)).toContain(
          'digest',
        );
        // No column was renamed or dropped.
        const columns = await db<{ column_name: string }[]>`
          select column_name from information_schema.columns
          where table_schema = ${old} and table_name = 'app_seal_log'`;
        expect(columns.map((c) => c.column_name).sort()).toEqual([
          'account_id',
          'api_key_id',
          'billed',
          'certificate_sha256',
          'digest',
          'document_digest',
          'id',
          'logged_at',
          'named_customer',
          'request_id',
          'sealed_for',
          'signature',
          'signed_attributes',
        ]);

        // The release before, still running during a rolling deploy, writes and reads as it did.
        const during = hash('sealed by the old release after the upgrade');
        await oldInsert(during, 'Acme');
        await oldInsert(during, 'Acme');
        expect(
          await db`select id, sealed_for, logged_at from app_seal_log
            where digest = ${during} order by logged_at desc limit 1`,
        ).toHaveLength(1);

        // The new release logs beside the old rows, and "digest" means the same in both.
        const store = postgresSealStore(db);
        const [key] = await db<{ id: string }[]>`
          insert into app_api_keys (id, workspace_id, name, key_hash, prefix, scopes)
          values (${`key_${randomUUID()}`}, ${ws.id}, 'Seal', ${hash(randomUUID())}, 'cvs_',
            ${['seal']})
          returning id`;
        const seal = {
          sealId: `seal_${randomUUID()}`,
          accountId: ws.accountId,
          apiKeyId: key!.id,
          requestId: randomUUID(),
          digest: hash('a document'),
          sealedFor: 'Old',
          namedCustomer: null,
          certificateSha256: CERTIFICATE_SHA,
          signedAttributes: 'AAAA',
          signedDigest: hash('the attributes the service built'),
          signature: 'AAAA',
          charge: false,
        };
        expect((await store.record(seal, NOW)).outcome).toBe('recorded');
        // A view keeps the columns it was made with, and reads the new line through them.
        const [seen] = await db`select digest, sealed_for from admin_seal_log_all
          where id = ${seal.sealId}`;
        expect(seen).toEqual({ digest: seal.signedDigest, sealed_for: 'Old' });
        const [row] = await db`select digest, document_digest from app_seal_log
          where id = ${seal.sealId}`;
        expect(row).toEqual({ digest: seal.signedDigest, document_digest: seal.digest });
        expect(await store.findBySignedDigest(seal.signedDigest)).toMatchObject({
          sealId: seal.sealId,
        });
        // Nobody is named from a seal logged before: those could be logged by anyone.
        expect(await store.findBySignedDigest(legacy)).toBeNull();
        expect(await store.findBySignedDigest(during)).toBeNull();
        // An old row whose requestId comes back is recognised as one.
        const [oldRow] = await db<{ request_id: string }[]>`
          select request_id from app_seal_log where digest = ${legacy} limit 1`;
        expect(await store.findRequest(ws.accountId, oldRow!.request_id)).toMatchObject({
          digest: null,
          signedAttributes: null,
        });
      } finally {
        await db.end();
        await admin.unsafe(`drop schema ${old} cascade`);
      }
    });
  });

  describe('migration 0027', () => {
    /** The first form of 0026, which was changed before any release: it renamed "digest". */
    const FIRST_0026 = `
alter table app_seal_log rename column digest to signed_digest;
alter index app_seal_log_digest_idx rename to app_seal_log_signed_digest_idx;
alter table app_seal_log
  add column document_digest text check (document_digest ~ '^[0-9a-f]{64}$'),
  add column signed_attributes text,
  add column sealed_through text;
create index app_seal_log_document_digest_idx on app_seal_log (document_digest, logged_at);
create unique index app_seal_log_signed_attributes_key on app_seal_log (signed_digest)
  where signed_attributes is not null;
`;
    const COLUMNS = [
      'account_id',
      'api_key_id',
      'billed',
      'certificate_sha256',
      'digest',
      'document_digest',
      'id',
      'logged_at',
      'named_customer',
      'request_id',
      'sealed_for',
      'signature',
      'signed_attributes',
    ];

    /** A database migrated up to 0026, with either form of it, and one workspace. */
    async function upTo0026(form: 'first' | 'released') {
      const name = `web_seal_0027_${form}_${process.pid}_${Date.now()}`;
      await admin.unsafe(`create schema ${name}`);
      const db = postgres(url!, { max: 2, onnotice: () => {}, connection: { search_path: name } });
      await migrateSignServer(db);
      await db`create table app_migrations (
        name text primary key, applied_at timestamptz not null default now())`;
      const at = appMigrations.findIndex((m) => m.name === '0026_seal_service_attributes');
      for (const migration of appMigrations.slice(0, at + 1)) {
        await db.unsafe(
          form === 'first' && migration.name === '0026_seal_service_attributes'
            ? FIRST_0026
            : migration.sql,
        );
        await db`insert into app_migrations (name) values (${migration.name})`;
      }
      const person = async (label: string) => {
        const id = randomUUID();
        await db`insert into auth_users (id, name, email)
          values (${id}, ${label}, ${`${label.toLowerCase()}-${id.slice(0, 6)}@example.com`})`;
        return id;
      };
      const ownerId = await person('Owner');
      const ws = await createWorkspace(
        db,
        { name: 'Hrvibe', userId: ownerId },
        { mode: 'hosted', freeOverrides: {} },
      );
      const adminId = await person('Admin');
      await db`insert into app_members (workspace_id, user_id, role)
        values (${ws.id}, ${adminId}, 'admin')`;
      // Keys as the release before made them: anyone who manages keys could tick the scope.
      const key = async (createdBy: string | null, scopes: string[], workspaceId = ws.id) => {
        const id = `key_${randomUUID()}`;
        await db`insert into app_api_keys (id, workspace_id, name, key_hash, prefix, created_by,
            scopes)
          values (${id}, ${workspaceId}, 'Key', ${hash(randomUUID())}, 'cvs_', ${createdBy},
            ${scopes})`;
        return id;
      };
      // An account whose owner is gone, with a key whose creator is gone too.
      const orphan = await createWorkspace(
        db,
        { name: 'Orphan', userId: await person('Gone') },
        { mode: 'hosted', freeOverrides: {} },
      );
      await db`update app_accounts set owner_user_id = null where id = ${orphan.accountId}`;
      const keys = {
        ownerSeal: await key(ownerId, ['seal']),
        adminSeal: await key(adminId, ['seal']),
        adminBoth: await key(adminId, ['envelopes', 'seal']),
        nobodySeal: await key(null, ['seal']),
        ownerlessSeal: await key(null, ['seal'], orphan.id),
        ownerlessEnvelopes: await key(null, ['envelopes'], orphan.id),
        adminEnvelopes: await key(adminId, ['envelopes']),
      };
      const drop = async () => {
        await db.end();
        await admin.unsafe(`drop schema ${name} cascade`);
      };
      const columns = async () =>
        (
          await db<{ column_name: string }[]>`
            select column_name from information_schema.columns
            where table_schema = ${name} and table_name = 'app_seal_log'`
        )
          .map((c) => c.column_name)
          .sort();
      return { db, ws, ownerId, adminId, keys, drop, columns };
    }

    it('repairs a database that ran the first form of 0026', async () => {
      const t = await upTo0026('first');
      try {
        expect(await t.columns()).toContain('signed_digest');
        // Rows as that form of the code wrote them: a seal of an ordinary account, and one an
        // internal account made for a customer, with the customer in sealed_for.
        const row = (sealedFor: string, sealedThrough: string | null, signedDigest: string) => t.db`
          insert into app_seal_log (id, account_id, request_id, signed_digest, document_digest,
            signed_attributes, sealed_for, sealed_through, certificate_sha256, signature,
            billed, logged_at)
          values (${`seal_${randomUUID()}`}, ${t.ws.accountId}, ${randomUUID()}, ${signedDigest},
            ${hash('a document')}, 'AAAA', ${sealedFor}, ${sealedThrough}, ${CERTIFICATE_SHA},
            'AAAA', false, ${NOW})`;
        const own = hash('attributes of a seal for the account itself');
        const customer = hash('attributes of a seal for a customer');
        await row('Hrvibe', null, own);
        await row('Utkarsh Traders', 'Hrvibe', customer);

        const applied = (await migrateAll(t.db)).filter((name) => name.startsWith('app/'));
        expect(applied).toEqual(['app/0027_seal_service_repair']);
        expect(await t.columns()).toEqual(COLUMNS);

        // The verified account is in sealed_for again, and the customer's name beside it.
        const rows = await t.db`
          select digest, sealed_for, named_customer from app_seal_log order by named_customer`;
        expect(rows.map((r) => ({ ...r }))).toEqual([
          { digest: customer, sealed_for: 'Hrvibe', named_customer: 'Utkarsh Traders' },
          { digest: own, sealed_for: 'Hrvibe', named_customer: null },
        ]);
        // The code of this release reads and writes it.
        const store = postgresSealStore(t.db);
        const found = await store.findBySignedDigest(customer);
        expect(found).toMatchObject({ sealedFor: 'Hrvibe' });
        expect(JSON.stringify(found)).not.toContain('Utkarsh');
        const seal = {
          sealId: `seal_${randomUUID()}`,
          accountId: t.ws.accountId,
          apiKeyId: t.keys.ownerSeal,
          requestId: randomUUID(),
          digest: hash('another document'),
          sealedFor: 'Hrvibe',
          namedCustomer: null,
          certificateSha256: CERTIFICATE_SHA,
          signedAttributes: 'BBBB',
          signedDigest: hash('new attributes'),
          signature: 'AAAA',
          charge: false,
        };
        expect((await store.record(seal, NOW)).outcome).toBe('recorded');
        // One line per set of signed attributes still holds.
        expect(
          (await store.record({ ...seal, sealId: 'seal_x', requestId: randomUUID() }, NOW)).outcome,
        ).toBe('busy');
        // A second run changes nothing.
        expect((await migrateAll(t.db)).filter((name) => name.startsWith('app/'))).toEqual([]);
      } finally {
        await t.drop();
      }
    });

    it('changes nothing in the seal log of a database that ran the released 0026', async () => {
      const t = await upTo0026('released');
      try {
        expect(await t.columns()).toEqual(COLUMNS);
        const digest = hash('attributes');
        await t.db`
          insert into app_seal_log (id, account_id, request_id, digest, document_digest,
            signed_attributes, sealed_for, named_customer, certificate_sha256, signature,
            billed, logged_at)
          values (${`seal_${randomUUID()}`}, ${t.ws.accountId}, ${randomUUID()}, ${digest},
            ${hash('a document')}, 'AAAA', 'Hrvibe', 'Utkarsh Traders', ${CERTIFICATE_SHA},
            'AAAA', false, ${NOW})`;
        const before = await t.db`select * from app_seal_log`;
        expect((await migrateAll(t.db)).filter((name) => name.startsWith('app/'))).toEqual([
          'app/0027_seal_service_repair',
        ]);
        expect(await t.columns()).toEqual(COLUMNS);
        expect(await t.db`select * from app_seal_log`).toEqual(before);
      } finally {
        await t.drop();
      }
    });

    it('revokes seal keys the owner of the account did not create, with an audit line each', async () => {
      for (const form of ['first', 'released'] as const) {
        const t = await upTo0026(form);
        try {
          await migrateAll(t.db);
          const live = await t.db<{ id: string }[]>`
            select id from app_api_keys where revoked_at is null`;
          // The owner's seal key and the admin's envelope key are untouched.
          expect(live.map((k) => k.id).sort()).toEqual(
            [t.keys.ownerSeal, t.keys.adminEnvelopes, t.keys.ownerlessEnvelopes].sort(),
          );
          const audit = await t.db<
            {
              target: string;
              workspace_id: string;
              account_id: string;
              data: Record<string, unknown>;
            }[]
          >`
            select target, workspace_id, account_id, data from app_audit_log
            where action = 'api_key.seal_revoked'`;
          expect(audit.map((a) => a.target).sort()).toEqual(
            // With the seal key of an account that has no owner: nobody there could have
            // created it, though "no creator" and "no owner" compare as the same.
            [t.keys.adminSeal, t.keys.adminBoth, t.keys.nobodySeal, t.keys.ownerlessSeal].sort(),
          );
          for (const line of audit.filter((a) => a.target !== t.keys.ownerlessSeal)) {
            expect(line).toMatchObject({
              workspace_id: t.ws.id,
              account_id: t.ws.accountId,
              data: { reason: 'created_by_not_account_owner', prefix: 'cvs_' },
            });
          }
          expect(audit.find((a) => a.target === t.keys.adminSeal)?.data.createdBy).toBe(t.adminId);
          // A revoked key no longer opens the seal service.
          expect(
            await postgresSealStore(t.db).findKey(
              (
                await t.db<{ key_hash: string }[]>`
                  select key_hash from app_api_keys where id = ${t.keys.adminSeal}`
              )[0]!.key_hash,
              NOW,
            ),
          ).toBeNull();
        } finally {
          await t.drop();
        }
      }
    });
  });

  describe('an internal account', () => {
    it('is verified, unlimited and never billed', async () => {
      const acct = await account('Hrvibe');
      await expect(
        setSealInternal(sql, { target: acct.accountId, internal: true, decidedBy: 'ops' }),
      ).rejects.toMatchObject({ code: 'invalid' });
      // The name an operator gives is checked like every other name printed on the verify page.
      for (const name of [
        'Hrvibe\u202E',
        'Hr\u200Bvibe',
        'Hrvibe\u3164',
        '\uFEFFHrvibe',
        'Hrvib\u0435', // a Cyrillic ie
        'Hrvibe\u001B[2J',
      ]) {
        await expect(
          setSealInternal(sql, { target: acct.accountId, internal: true, decidedBy: 'ops', name }),
        ).rejects.toMatchObject({ code: 'invalid' });
      }
      await setSealInternal(sql, {
        target: acct.accountId,
        internal: true,
        decidedBy: 'ops',
        name: 'Hrvibe',
      });
      const digest = hash('payslip');
      for (const body of [{ digest }, {}, { sealedFor: 'Utazzo World' }]) {
        expect((await ask(acct.key.key, body)).status).toBe(200);
      }
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(0);
      const rows = await sql<
        { billed: boolean; sealed_for: string; named_customer: string | null; digest: string }[]
      >`
        select billed, sealed_for, named_customer, digest from app_seal_log
        where account_id = ${acct.accountId}
        order by named_customer nulls first`;
      expect(rows.map((row) => row.billed)).toEqual([false, false, false]);
      // Every seal is for the verified account. The customer it named is kept beside it.
      expect(rows.map((row) => [row.sealed_for, row.named_customer])).toEqual([
        ['Hrvibe', null],
        ['Hrvibe', null],
        ['Hrvibe', 'Utazzo World'],
      ]);
      // The verify page names the verified account and never the customer.
      const found = await service().lookup(rows[2]!.digest);
      expect(found).toEqual({
        sealId: expect.any(String),
        sealedFor: 'Hrvibe',
        sealedAt: expect.any(String),
      });
      expect(JSON.stringify(found)).not.toContain('Utazzo');
      expect(await sealCreditHistory(sql, acct.accountId)).toEqual([]);

      // An internal account is not decided on like a customer.
      await expect(
        decideSealVerification(sql, {
          target: acct.accountId,
          decision: 'suspend',
          decidedBy: 'ops',
          note: 'x',
        }),
      ).rejects.toMatchObject({ code: 'conflict' });

      // Taking the flag off never leaves the account approved by default.
      await setSealInternal(sql, { target: acct.accountId, internal: false, decidedBy: 'ops' });
      expect(errorOf(await ask(acct.key.key))).toBe('not_verified');
    });
  });

  describe('seal credits', () => {
    it('grants once per reference and by an operator with a record', async () => {
      const acct = await account();
      expect(
        await grantSealCredits(sql, { accountId: acct.accountId, credits: 10, ref: 'o1' }),
      ).toBe(true);
      expect(
        await grantSealCredits(sql, { accountId: acct.accountId, credits: 10, ref: 'o1' }),
      ).toBe(false);
      await expect(
        grantSealCredits(sql, { accountId: acct.accountId, credits: 0, ref: 'o2' }),
      ).rejects.toThrow();
      await grantSealCreditsByOperator(sql, {
        target: acct.slug,
        credits: 5,
        decidedBy: 'ops',
        note: 'Bank transfer 4411',
      });
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(15);
      const [audit] = await sql<{ data: { credits: number; by: string } }[]>`
        select data from app_audit_log
        where account_id = ${acct.accountId} and action = 'seal.credits_granted_by_operator'`;
      expect(audit?.data).toMatchObject({ credits: 5, by: 'ops' });
    });

    it('sells a pack through the order engine and adds the credits once', async () => {
      const acct = await approved(0);
      const buy = (credits: number) =>
        createSealCreditsOrder(sql, deps, {
          accountId: acct.accountId,
          userId: acct.owner.id,
          plan: 'free',
          credits,
        });
      // Billing details come first: they are printed on the invoice.
      await expect(buy(100)).rejects.toBeInstanceOf(AppError);
      await saveBillingDetails(sql, {
        accountId: acct.accountId,
        userId: acct.owner.id,
        details: BUYER,
      });
      // Only the packs on offer.
      await expect(buy(7)).rejects.toBeInstanceOf(AppError);

      const { order } = await buy(100);
      expect(order).toMatchObject({ kind: 'seal_credits', status: 'created' });
      // 100 seals at Rs 4 plus 18% GST.
      expect(order.tax.totalPaise).toBe(47_200);
      const payment = razorpay.pay(order.razorpayOrderId);
      const confirm = () =>
        confirmCheckout(sql, deps, {
          accountId: acct.accountId,
          razorpayOrderId: order.razorpayOrderId,
          paymentId: payment.id,
          signature: createHmac('sha256', KEY_SECRET)
            .update(`${order.razorpayOrderId}|${payment.id}`)
            .digest('hex'),
        });
      expect(await confirm()).toMatchObject({ status: 'paid', kind: 'seal_credits' });
      await confirm();
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(100);
      expect((await ask(acct.key.key)).status).toBe(200);
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(99);
    });

    it('removes unused test credits on going live and keeps what was used or paid for', async () => {
      const acct = await account();
      const at = { accountId: acct.accountId };
      await grantSealCredits(sql, { ...at, credits: 10, ref: 'test_order', mode: 'test' });
      await grantSealCredits(sql, { ...at, credits: 4, ref: 'live_order', mode: 'live' });
      expect(await voidTestSealCredits(sql, NOW)).toBeGreaterThanOrEqual(10);
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(4);
      await voidTestSealCredits(sql, new Date(NOW.getTime() + 60_000));
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(4);
    });

    it('refuses to sell while no price is set on a live install', async () => {
      const acct = await approved(0);
      await saveBillingDetails(sql, {
        accountId: acct.accountId,
        userId: acct.owner.id,
        details: BUYER,
      });
      const live = billingConfig({
        ...ENV,
        SEAL_PRICE_INR: undefined,
        RAZORPAY_KEY_ID: 'rzp_live_TESTKEY123',
        RAZORPAY_WEBHOOK_SECRET: 'webhook-secret',
        BILLING_LIVE: 'true',
      });
      await expect(
        createSealCreditsOrder(
          sql,
          { ...deps, config: live },
          {
            accountId: acct.accountId,
            userId: acct.owner.id,
            plan: 'free',
            credits: 100,
          },
        ),
      ).rejects.toBeInstanceOf(AppError);
    });
  });

  describe('the operator', () => {
    it('lists the queue with usage and reads seals per day, without digests', async () => {
      const acct = await approved(3);
      await ask(acct.key.key);
      await ask(acct.key.key);
      const [row] = (await listSealAccounts(sql, { status: 'approved' })).filter(
        (a) => a.accountId === acct.accountId,
      );
      expect(row).toMatchObject({
        owner: acct.owner.email,
        status: 'approved',
        internal: false,
        organisationName: DETAILS.organisationName,
        taxId: DETAILS.taxId,
        credits: 1,
        seals: 2,
        decidedBy: 'ops@codevibe.example',
      });
      await expect(listSealAccounts(sql, { status: 'anything' })).rejects.toMatchObject({
        code: 'invalid',
      });
    });

    it('answers through the admin API with the token, and writes who decided', async () => {
      const acct = await account();
      await submitSealVerification(sql, {
        accountId: acct.accountId,
        userId: acct.owner.id,
        details: DETAILS,
      });
      const api = createSealAdminApi({
        sql,
        token: ADMIN_TOKEN,
        limiter: memoryRateLimiter(),
        now: () => NOW,
      });
      const call = (method: 'GET' | 'POST', body: unknown, query = '') =>
        api.accounts({
          method,
          authorization: `Bearer ${ADMIN_TOKEN}`,
          address: '203.0.113.7',
          query: new URLSearchParams(query),
          body: body === null ? null : JSON.stringify(body),
        });

      const queue = await call('GET', null, 'status=pending');
      expect(queue.status).toBe(200);
      expect(
        (queue.body as { accounts: { accountId: string }[] }).accounts.map((a) => a.accountId),
      ).toContain(acct.accountId);

      const approvedNow = await call('POST', {
        action: 'approve',
        target: acct.accountId,
        decidedBy: 'Shubham',
      });
      expect(approvedNow).toEqual({
        status: 200,
        body: { accountId: acct.accountId, from: 'pending', to: 'approved' },
      });
      expect(
        (
          await call('POST', {
            action: 'approve',
            target: acct.accountId,
            decidedBy: 'Shubham',
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await call('POST', {
            action: 'approve',
            target: 'acct_missing',
            decidedBy: 'Shubham',
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await call('POST', {
            action: 'grant_credits',
            target: acct.accountId,
            decidedBy: 'Shubham',
            credits: 2,
          })
        ).status,
      ).toBe(200);
      expect(await sealCreditBalance(sql, acct.accountId)).toBe(2);

      const [audit] = await sql<{ data: { by: string } }[]>`
        select data from app_audit_log
        where account_id = ${acct.accountId} and action = 'seal.verification_approved'`;
      expect(audit?.data.by).toBe('Shubham');

      const usage = await api.usage({
        method: 'GET',
        authorization: `Bearer ${ADMIN_TOKEN}`,
        address: null,
        query: new URLSearchParams({ target: acct.accountId }),
        body: null,
      });
      expect(usage).toEqual({ status: 200, body: { accountId: acct.accountId, days: [] } });
      expect((await sealUsageByDay(sql, { target: acct.slug })).accountId).toBe(acct.accountId);
    });
  });
});
