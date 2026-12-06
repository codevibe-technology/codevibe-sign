import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  memoryFileStore,
  memoryRateLimiter,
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
    overrides: { includedPlans?: readonly ('free' | 'cloud' | 'unlimited')[] } = {},
  ) =>
    createSealService({
      store: postgresSealStore(sql),
      keyHolder: () => holder,
      limiter: memoryRateLimiter(),
      now: () => NOW,
      newSealId: () => `seal_${randomUUID().replaceAll('-', '')}`,
      includedPlans: () => overrides.includedPlans ?? [],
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
    expect(await migrateAll(sql)).toContain('app/0026_seal_service_attributes');
  });

  beforeEach(() => {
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
        signed_digest: signedDigest,
        signed_attributes: signedAttributes,
        sealed_for: DETAILS.organisationName,
        sealed_through: null,
        api_key_id: acct.key.id,
        billed: true,
      });
      // Nothing of a document is kept: these are all the columns there are.
      expect(Object.keys(rows[0]!).sort()).toEqual([
        'account_id',
        'api_key_id',
        'billed',
        'certificate_sha256',
        'document_digest',
        'id',
        'logged_at',
        'request_id',
        'sealed_for',
        'sealed_through',
        'signature',
        'signed_attributes',
        'signed_digest',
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

    it('logs each set of signed attributes once, and charges nothing for the one that waits', async () => {
      const a = await approved(1);
      const b = await approved(1);
      const digest = hash('one digest, two accounts, the same second');
      const first = await ask(a.key.key, { digest });
      const second = await ask(b.key.key, { digest });
      expect(first.status).toBe(200);
      expect(second.status).toBe(503);
      expect(await sealCreditBalance(sql, b.accountId)).toBe(1);
      expect(await sql`select 1 from app_seal_log where document_digest = ${digest}`).toHaveLength(
        1,
      );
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

  describe('an internal account', () => {
    it('is verified, unlimited and never billed', async () => {
      const acct = await account('Hrvibe');
      await expect(
        setSealInternal(sql, { target: acct.accountId, internal: true, decidedBy: 'ops' }),
      ).rejects.toMatchObject({ code: 'invalid' });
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
        { billed: boolean; sealed_for: string; sealed_through: string | null }[]
      >`
        select billed, sealed_for, sealed_through from app_seal_log
        where account_id = ${acct.accountId}
        order by sealed_for`;
      expect(rows.map((row) => row.billed)).toEqual([false, false, false]);
      expect(rows.map((row) => [row.sealed_for, row.sealed_through])).toEqual([
        ['Hrvibe', null],
        ['Hrvibe', null],
        ['Utazzo World', 'Hrvibe'],
      ]);
      // The verify page names the customer and the platform it was sealed through.
      const [customer] = await sql<{ signed_digest: string }[]>`
        select signed_digest from app_seal_log
        where account_id = ${acct.accountId} and sealed_for = 'Utazzo World'`;
      expect(await service().lookup(customer!.signed_digest)).toMatchObject({
        sealedFor: 'Utazzo World',
        sealedThrough: 'Hrvibe',
      });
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
