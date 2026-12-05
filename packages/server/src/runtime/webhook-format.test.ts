import { describe, expect, it } from 'vitest';
import type { WebhookDeliveryReport } from '../options';
import { envelopeBody, harness, PNG, START, WEBHOOK_SECRET } from '../testing/harness';
import { RETRY_DELAYS_MS } from './jobs';
import { buildWebhookBody, signWebhook, verifyWebhook } from './webhooks';

const now = new Date('2026-03-02T09:00:00Z');
type H = ReturnType<typeof harness>;

const typeOf = (body: string) => (JSON.parse(body) as { type: string }).type;
const deliveryOf = (h: H, type: string) => h.deliveries.find((d) => typeOf(d.body) === type)!;

/** Sends the standard envelope and has Asha sign it. */
async function sendAndSign(h: H) {
  const { json: envelope } = await h.call('POST', '/v1/envelopes', {
    body: envelopeBody({ send: true }),
  });
  const asha = envelope.recipients[0];
  const fieldId = envelope.fields.find(
    (f: { recipientId: string; type: string }) =>
      f.recipientId === asha.id && f.type === 'signature',
  ).id;
  const token = h.tokenFor('asha@example.com');
  await h.call('POST', `/v1/sign/${token}/view`);
  await h.call('POST', `/v1/sign/${token}/submit`, {
    body: { consent: true, values: [{ fieldId, value: PNG }] },
  });
  return { envelope, asha };
}

describe('webhook body', () => {
  it('is unchanged by default, field for field and in the same order', async () => {
    const h = harness();
    const { json: envelope } = await h.call('POST', '/v1/envelopes', {
      body: envelopeBody({ send: true }),
    });
    const sent = JSON.parse(deliveryOf(h, 'envelope.sent').body);
    expect(Object.keys(sent)).toEqual(['id', 'type', 'createdAt', 'data']);
    expect(Object.keys(sent.data)).toEqual(['envelope']);
    expect(Object.keys(sent.data.envelope.recipients[0])).toEqual([
      'id',
      'name',
      'email',
      'role',
      'status',
      'actedAt',
    ]);
    expect(sent.data.envelope.recipients[0].email).toBe('asha@example.com');
    expect(sent.data.envelope.id).toBe(envelope.id);
  });

  it('names the recipient who viewed and who signed', async () => {
    const h = harness();
    const { asha } = await sendAndSign(h);
    for (const type of ['recipient.viewed', 'recipient.signed']) {
      const body = JSON.parse(deliveryOf(h, type).body);
      expect(body.data.recipient).toMatchObject({
        id: asha.id,
        name: 'Asha Rao',
        email: 'asha@example.com',
      });
    }
    // Ravi is invited next; that event is about him, not Asha.
    const notified = h.deliveries.filter((d) => typeOf(d.body) === 'recipient.notified');
    expect(JSON.parse(notified.at(-1)!.body).data.recipient.name).toBe('Ravi Kumar');
    expect(JSON.parse(deliveryOf(h, 'envelope.sent').body).data.recipient).toBeUndefined();
  });

  it('names the recipient who declined, and says so in the report', async () => {
    const reports: WebhookDeliveryReport[] = [];
    const h = harness({ onWebhookDelivery: (r) => void reports.push(r) });
    const { json: envelope } = await h.call('POST', '/v1/envelopes', {
      body: envelopeBody({ send: true }),
    });
    await h.call('POST', `/v1/sign/${h.tokenFor('asha@example.com')}/decline`, {
      body: { reason: 'Wrong salary' },
    });
    const body = JSON.parse(deliveryOf(h, 'recipient.declined').body);
    expect(body.data.recipient).toMatchObject({
      id: envelope.recipients[0].id,
      status: 'declined',
    });
    const report = reports.find((r) => r.event === 'recipient.declined')!;
    expect(report).toMatchObject({
      envelopeId: envelope.id,
      recipientId: envelope.recipients[0].id,
    });
    // The envelope's own declined event is recorded against the same recipient.
    expect(reports.find((r) => r.event === 'envelope.declined')?.recipientId).toBe(
      envelope.recipients[0].id,
    );
  });

  it('sends only the recipient fields asked for', async () => {
    const h = harness({ webhookFormat: { recipientFields: ['name', 'status'] } });
    await sendAndSign(h);
    expect(h.deliveries.length).toBeGreaterThan(0);
    for (const delivery of h.deliveries) {
      expect(delivery.body).not.toContain('@example.com');
      const body = JSON.parse(delivery.body);
      for (const r of body.data.envelope.recipients) {
        expect(Object.keys(r)).toEqual(['id', 'name', 'status']);
      }
    }
    const signed = JSON.parse(deliveryOf(h, 'recipient.signed').body);
    expect(Object.keys(signed.data.recipient)).toEqual(['id', 'name', 'status']);
  });

  it('lets the host shape the body before it is signed, keeping id, type and createdAt', async () => {
    const seen: string[] = [];
    const h = harness({
      webhookFormat: {
        recipientFields: ['name'],
        body: ({ event, envelope, recipient, workspaceId, body }) => {
          seen.push(`${workspaceId}:${event}`);
          return {
            ...body,
            id: 'not-this',
            data: {
              documentId: envelope?.id ?? null,
              actor: recipient?.name ?? null,
              names: (body.data.envelope as { recipients: { name: string }[] }).recipients.map(
                (r) => r.name,
              ),
            },
          };
        },
      },
    });
    const { envelope } = await sendAndSign(h);
    const delivery = deliveryOf(h, 'recipient.signed');
    const body = JSON.parse(delivery.body);
    expect(body).toMatchObject({
      type: 'recipient.signed',
      data: {
        documentId: envelope.id,
        actor: 'Asha Rao',
        names: ['Asha Rao', 'Ravi Kumar', 'HR Team'],
      },
    });
    expect(body.id).toBe(delivery.headers['x-codevibe-delivery']);
    expect(body.createdAt).toBe(START.toISOString());
    expect(verifyWebhook(WEBHOOK_SECRET, delivery.headers, delivery.body, { now })).toBe(true);
    expect(seen).toContain('default:recipient.signed');
  });

  it('keeps the bytes it froze when a shaped delivery is retried', async () => {
    let calls = 0;
    const h = harness({
      webhookFormat: { body: ({ body }) => ({ ...body, data: { call: ++calls } }) },
    });
    h.setWebhookStatus(500);
    await h.call('POST', '/v1/envelopes', { body: envelopeBody({ send: true }) });
    const first = h.deliveries.map((d) => d.body);
    const shaped = calls;
    h.advance(RETRY_DELAYS_MS[0]!);
    await h.server.tick();
    expect(h.deliveries.slice(first.length).map((d) => d.body)).toEqual(first);
    expect(calls).toBe(shaped);
  });

  it('falls back to a minimal body when the shaping function throws', async () => {
    const h = harness({
      webhookFormat: {
        body: () => {
          throw new Error('mapper broke');
        },
      },
    });
    const { asha, envelope } = await sendAndSign(h);
    const body = JSON.parse(deliveryOf(h, 'recipient.signed').body);
    expect(body.data).toEqual({
      envelope: { id: envelope.id, status: 'in_progress' },
      recipient: { id: asha.id },
    });
    expect(h.logs.some((l) => l.message.startsWith('webhookFormat.body failed'))).toBe(true);
  });

  it('keeps the default body byte for byte for callers of buildWebhookBody', () => {
    const envelope = {
      id: 'env_1',
      title: 'NDA',
      status: 'sent',
      recipients: [{ id: 'r1', name: 'Asha', email: 'a@x.in', role: 'signer', status: 'pending' }],
    } as unknown as Parameters<typeof buildWebhookBody>[2];
    expect(JSON.stringify(buildWebhookBody('d1', 'envelope.sent', envelope, now))).toBe(
      '{"id":"d1","type":"envelope.sent","createdAt":"2026-03-02T09:00:00.000Z","data":' +
        '{"envelope":{"id":"env_1","title":"NDA","status":"sent","metadata":{},"completedAt":null,' +
        '"recipients":[{"id":"r1","name":"Asha","email":"a@x.in","role":"signer","status":"pending",' +
        '"actedAt":null}]}}}',
    );
  });
});

describe('webhook brand', () => {
  it('uses the configured headers, user agent and name', async () => {
    const h = harness({
      webhookFormat: {
        name: 'Hrvibe',
        signatureHeader: 'X-Hrvibe-Signature',
        deliveryHeader: 'x-hrvibe-delivery',
        userAgent: 'hrvibe-webhooks/1.0',
      },
    });
    const report = await h.server.sendTestWebhook({
      workspaceId: 'default',
      url: 'https://hooks.example.com/sign',
    });
    const delivery = h.deliveries[0]!;
    expect(delivery.headers['user-agent']).toBe('hrvibe-webhooks/1.0');
    expect(delivery.headers['x-hrvibe-delivery']).toBe(report.deliveryId);
    expect(delivery.headers['x-codevibe-signature']).toBeUndefined();
    expect(delivery.headers['x-codevibe-delivery']).toBeUndefined();
    expect(JSON.parse(delivery.body).data.message).toBe(
      'This is a test event from Hrvibe. Answer with any 2xx status.',
    );
    const header = delivery.headers['x-hrvibe-signature'];
    expect(verifyWebhook(WEBHOOK_SECRET, header, delivery.body, { now })).toBe(true);
    // All the headers, with the configured name.
    expect(
      verifyWebhook(WEBHOOK_SECRET, delivery.headers, delivery.body, {
        now,
        header: 'x-hrvibe-signature',
      }),
    ).toBe(true);
    expect(
      verifyWebhook(WEBHOOK_SECRET, new Headers(delivery.headers), delivery.body, {
        now,
        header: 'X-Hrvibe-Signature',
      }),
    ).toBe(true);
    // Without the name the default header is read, which this server does not send.
    expect(verifyWebhook(WEBHOOK_SECRET, delivery.headers, delivery.body, { now })).toBe(false);
  });

  it('shapes the test event too', async () => {
    const h = harness({
      webhookFormat: {
        body: ({ event, envelope, body }) => ({
          ...body,
          data: { event, hasEnvelope: !!envelope },
        }),
      },
    });
    await h.server.sendTestWebhook({
      workspaceId: 'default',
      url: 'https://hooks.example.com/sign',
    });
    expect(JSON.parse(h.deliveries[0]!.body).data).toEqual({
      event: 'webhook.test',
      hasEnvelope: false,
    });
  });

  it('refuses bad settings at start-up', () => {
    expect(() => harness({ webhookFormat: { signatureHeader: 'bad header' } })).toThrow(
      /signatureHeader/,
    );
    expect(() => harness({ webhookFormat: { deliveryHeader: 'content-type' } })).toThrow(
      /deliveryHeader/,
    );
    expect(() =>
      harness({ webhookFormat: { signatureHeader: 'x-a', deliveryHeader: 'X-A' } }),
    ).toThrow(/must differ/);
    expect(() => harness({ webhookFormat: { userAgent: 'two\nlines' } })).toThrow(/userAgent/);
    expect(() => harness({ webhookFormat: { name: '' } })).toThrow(/name/);
    expect(() => harness({ webhookFormat: { recipientFields: ['phone' as 'name'] } })).toThrow(
      /unknown field "phone"/,
    );
    expect(() => harness({ webhookEffects: 'later' as 'queue' })).toThrow(/webhookEffects/);
  });

  it('reads a signature from repeated or plain-object headers', () => {
    const body = '{"id":"1"}';
    const t = Math.floor(now.getTime() / 1000);
    const header = signWebhook(WEBHOOK_SECRET, body, t);
    expect(verifyWebhook(WEBHOOK_SECRET, { 'X-Codevibe-Signature': header }, body, { now })).toBe(
      true,
    );
    expect(verifyWebhook(WEBHOOK_SECRET, { 'x-codevibe-signature': [header] }, body, { now })).toBe(
      true,
    );
    expect(verifyWebhook(WEBHOOK_SECRET, {}, body, { now })).toBe(false);
  });
});

describe('webhookEffects', () => {
  /** A receiver that answers only when released, like a slow endpoint. */
  function slowReceiver() {
    const pending: (() => void)[] = [];
    let posted = 0;
    let open = false;
    const fetch = (async () => {
      posted++;
      if (!open) await new Promise<void>((resolve) => pending.push(resolve));
      return new Response(null, { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    return {
      fetch,
      posted: () => posted,
      release: () => {
        open = true;
        pending.splice(0).forEach((r) => r());
      },
    };
  }

  it('background: the request returns before a slow receiver answers, effects still awaited', async () => {
    const slow = slowReceiver();
    const h = harness({ effects: 'await', webhookEffects: 'background', fetch: slow.fetch });
    const res = await h.call('POST', '/v1/envelopes', { body: envelopeBody({ send: true }) });
    expect(res.status).toBe(201);
    // Invitations are mailed before the response, as with `effects: 'await'`.
    expect(h.mailer.sent.some((m) => m.to === 'asha@example.com')).toBe(true);
    expect(slow.posted()).toBeGreaterThan(0);
    slow.release();
    await h.server.idle();
    expect((await h.server.tick()).jobs).toBe(0);
  });

  it('queue: deliveries wait for the next tick', async () => {
    const h = harness({ webhookEffects: 'queue' });
    await h.call('POST', '/v1/envelopes', { body: envelopeBody({ send: true }) });
    expect(h.deliveries).toHaveLength(0);
    expect(h.mailer.sent.some((m) => m.to === 'asha@example.com')).toBe(true);
    const result = await h.server.tick();
    expect(result.jobs).toBeGreaterThan(0);
    expect(result.failedJobs).toBe(0);
    expect(h.deliveries.map((d) => typeOf(d.body))).toEqual(
      expect.arrayContaining(['envelope.sent', 'recipient.notified']),
    );
  });

  it('await: webhooks run with the request when effects are in the background', async () => {
    const h = harness({ effects: 'background', webhookEffects: 'await' });
    await h.call('POST', '/v1/envelopes', { body: envelopeBody({ send: true }) });
    expect(h.deliveries.length).toBeGreaterThan(0);
    await h.server.idle();
  });

  it('by default follows effects, as before', async () => {
    const h = harness();
    await h.call('POST', '/v1/envelopes', { body: envelopeBody({ send: true }) });
    expect(h.deliveries.length).toBeGreaterThan(0);
  });
});

describe('redeliverWebhook', () => {
  it('builds the body again from the envelope as it is now, from the report alone', async () => {
    const reports: WebhookDeliveryReport[] = [];
    const h = harness({
      onWebhookDelivery: (r) => void reports.push(r),
      webhookFormat: { recipientFields: ['name', 'status'] },
    });
    const { asha, envelope } = await sendAndSign(h);
    const original = reports.find((r) => r.event === 'recipient.signed')!;
    h.advance(60_000);
    const report = await h.server.redeliverWebhook({
      workspaceId: original.workspaceId,
      url: original.url,
      deliveryId: original.deliveryId,
      event: original.event,
      envelopeId: original.envelopeId!,
      recipientId: original.recipientId,
    });
    expect(report).toMatchObject({
      deliveryId: original.deliveryId,
      event: 'recipient.signed',
      envelopeId: envelope.id,
      recipientId: asha.id,
      outcome: 'delivered',
    });
    const delivery = h.deliveries.at(-1)!;
    const body = JSON.parse(delivery.body);
    expect(body).toMatchObject({
      id: original.deliveryId,
      type: 'recipient.signed',
      createdAt: new Date(START.getTime() + 60_000).toISOString(),
      data: { recipient: { id: asha.id, name: 'Asha Rao', status: 'signed' } },
    });
    expect(delivery.body).not.toContain('@example.com');
    expect(delivery.headers['x-codevibe-delivery']).toBe(original.deliveryId);
    expect(
      verifyWebhook(WEBHOOK_SECRET, delivery.headers, delivery.body, {
        now: new Date(START.getTime() + 60_000),
      }),
    ).toBe(true);
  });

  it('refuses an envelope from another workspace', async () => {
    const h = harness();
    const { json: envelope } = await h.call('POST', '/v1/envelopes', {
      body: envelopeBody({ send: true }),
    });
    await expect(
      h.server.redeliverWebhook({
        workspaceId: 'ws_other',
        url: 'https://hooks.example.com/sign',
        deliveryId: 'd_1',
        event: 'envelope.sent',
        envelopeId: envelope.id,
      }),
    ).rejects.toMatchObject({ code: 'ENVELOPE_NOT_FOUND' });
  });
});
