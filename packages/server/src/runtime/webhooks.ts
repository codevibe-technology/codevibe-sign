import type { Envelope, Recipient } from '@codevibe_technology/sign-core';
import { constantTimeEqual, hmacSha256Hex } from '../crypto';
import type {
  WebhookBody,
  WebhookDeliveryReport,
  WebhookFormat,
  WebhookRecipientField,
  WebhookTarget,
} from '../options';
import { DEFAULT_WORKSPACE } from '../tenancy';
import type { Runtime } from './context';
import { checkWebhookUrl, pinnedPost, resolveWebhookAddress } from './webhook-guard';

/** The default header that carries the signature; see `webhookFormat.signatureHeader`. */
export const SIGNATURE_HEADER = 'x-codevibe-signature';
/** The default header that carries the delivery id; see `webhookFormat.deliveryHeader`. */
export const DELIVERY_HEADER = 'x-codevibe-delivery';
const DEFAULT_USER_AGENT = 'codevibe-sign-webhooks';
const DEFAULT_NAME = 'Codevibe Sign';
const CONNECT_TIMEOUT_MS = 5_000;
const TOTAL_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

const RECIPIENT_FIELDS: readonly WebhookRecipientField[] = [
  'name',
  'email',
  'role',
  'status',
  'actedAt',
];
/** Headers the server sets itself, which a configured name must not replace. */
const RESERVED_HEADERS = new Set(['content-type', 'content-length', 'user-agent', 'host']);
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

export interface ResolvedWebhookFormat {
  recipientFields: ReadonlySet<WebhookRecipientField>;
  body?: WebhookFormat['body'];
  name: string;
  signatureHeader: string;
  deliveryHeader: string;
  userAgent: string;
}

function headerName(value: string | undefined, fallback: string, option: string): string {
  if (value === undefined) return fallback;
  const name = value.trim().toLowerCase();
  if (!HEADER_NAME.test(name) || RESERVED_HEADERS.has(name)) {
    throw new Error(`webhookFormat.${option} must be a header name such as x-acme-signature`);
  }
  return name;
}

function oneLine(value: string | undefined, fallback: string, option: string): string {
  if (value === undefined) return fallback;
  if (!/^[\x20-\x7e]{1,200}$/.test(value) || value.trim() === '') {
    throw new Error(
      `webhookFormat.${option} must be plain text on one line, at most 200 characters`,
    );
  }
  return value;
}

/** Checks `webhookFormat` once at start-up and fills in the defaults. */
export function resolveWebhookFormat(format: WebhookFormat = {}): ResolvedWebhookFormat {
  const fields = format.recipientFields ?? RECIPIENT_FIELDS;
  for (const field of fields) {
    if (!RECIPIENT_FIELDS.includes(field)) {
      throw new Error(
        `webhookFormat.recipientFields: unknown field "${String(field)}". Use ${RECIPIENT_FIELDS.join(', ')}.`,
      );
    }
  }
  if (format.body !== undefined && typeof format.body !== 'function') {
    throw new Error('webhookFormat.body must be a function');
  }
  const signatureHeader = headerName(format.signatureHeader, SIGNATURE_HEADER, 'signatureHeader');
  const deliveryHeader = headerName(format.deliveryHeader, DELIVERY_HEADER, 'deliveryHeader');
  if (signatureHeader === deliveryHeader) {
    throw new Error('webhookFormat.signatureHeader and deliveryHeader must differ');
  }
  return {
    recipientFields: new Set(fields),
    ...(format.body ? { body: format.body } : {}),
    name: oneLine(format.name, DEFAULT_NAME, 'name'),
    signatureHeader,
    deliveryHeader,
    userAgent: oneLine(format.userAgent, DEFAULT_USER_AGENT, 'userAgent'),
  };
}

export interface WebhookPayload {
  url: string;
  /** Missing on jobs queued before workspaces: those belong to the default workspace. */
  workspaceId?: string;
  deliveryId: string;
  body: string;
  /** Missing on jobs queued before these were recorded; the report then reads the body. */
  event?: string;
  envelopeId?: string;
  recipientId?: string;
}

/** A recipient with only the fields the server is set to send, in a fixed order. */
function recipientView(r: Recipient, fields: ReadonlySet<WebhookRecipientField>) {
  return {
    id: r.id,
    ...(fields.has('name') ? { name: r.name } : {}),
    ...(fields.has('email') ? { email: r.email ?? null } : {}),
    ...(fields.has('role') ? { role: r.role } : {}),
    ...(fields.has('status') ? { status: r.status } : {}),
    ...(fields.has('actedAt') ? { actedAt: r.actedAt ?? null } : {}),
  };
}

/**
 * The default body, before `webhookFormat.body`. With every recipient field and no acting
 * recipient it is byte for byte the body earlier versions sent.
 */
export function buildWebhookBody(
  deliveryId: string,
  event: string,
  envelope: Envelope,
  now: Date,
  options: {
    recipient?: Recipient | null;
    recipientFields?: ReadonlySet<WebhookRecipientField>;
  } = {},
): WebhookBody {
  const fields = options.recipientFields ?? new Set(RECIPIENT_FIELDS);
  return {
    id: deliveryId,
    type: event,
    createdAt: now.toISOString(),
    data: {
      envelope: {
        id: envelope.id,
        title: envelope.title,
        status: envelope.status,
        metadata: envelope.metadata ?? {},
        completedAt: envelope.completedAt ?? null,
        recipients: envelope.recipients.map((r) => recipientView(r, fields)),
      },
      ...(options.recipient ? { recipient: recipientView(options.recipient, fields) } : {}),
    },
  };
}

export const TEST_EVENT = 'webhook.test';

/** A delivery that only checks the receiver: no envelope, just a fixed message. */
export function buildTestWebhookBody(
  deliveryId: string,
  now: Date,
  name = DEFAULT_NAME,
): WebhookBody {
  return {
    id: deliveryId,
    type: TEST_EVENT,
    createdAt: now.toISOString(),
    data: { message: `This is a test event from ${name}. Answer with any 2xx status.` },
  };
}

/**
 * Runs `webhookFormat.body` and serialises the result. The body is frozen here, when the event
 * happens, so retries deliver the same bytes.
 */
export async function shapeWebhookBody(
  rt: Runtime,
  input: {
    workspaceId: string;
    envelope: Envelope | null;
    recipient: Recipient | null;
    body: WebhookBody;
  },
): Promise<string> {
  const shape = rt.webhookFormat.body;
  const { body } = input;
  if (!shape) return JSON.stringify(body);
  try {
    const shaped = await shape({ event: body.type, ...input });
    if (typeof shaped !== 'object' || shaped === null || Array.isArray(shaped)) {
      throw new Error('webhookFormat.body must return an object');
    }
    return JSON.stringify({ ...shaped, id: body.id, type: body.type, createdAt: body.createdAt });
  } catch (err) {
    rt.logger.error('webhookFormat.body failed, sending a minimal body', {
      delivery: body.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return JSON.stringify({
      id: body.id,
      type: body.type,
      createdAt: body.createdAt,
      data: {
        ...(input.envelope
          ? { envelope: { id: input.envelope.id, status: input.envelope.status } }
          : {}),
        ...(input.recipient ? { recipient: { id: input.recipient.id } } : {}),
      },
    });
  }
}

/** The body of one event delivery, after `recipientFields` and `webhookFormat.body`. */
export function eventWebhookBody(
  rt: Runtime,
  input: {
    deliveryId: string;
    event: string;
    workspaceId: string;
    envelope: Envelope;
    recipientId?: string | null;
    now: Date;
  },
): Promise<string> {
  const recipient = input.recipientId
    ? (input.envelope.recipients.find((r) => r.id === input.recipientId) ?? null)
    : null;
  const body = buildWebhookBody(input.deliveryId, input.event, input.envelope, input.now, {
    recipient,
    recipientFields: rt.webhookFormat.recipientFields,
  });
  return shapeWebhookBody(rt, {
    workspaceId: input.workspaceId,
    envelope: input.envelope,
    recipient,
    body,
  });
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. */
export function signWebhook(secret: string, body: string, timestamp: number): string {
  return `t=${timestamp},v1=${hmacSha256Hex(secret, `${timestamp}.${body}`)}`;
}

/**
 * Request headers as frameworks hand them over: a `Headers` object, or a plain object such as
 * Node's `IncomingHttpHeaders`.
 */
export type SignatureHeaders =
  { get(name: string): string | null } | Record<string, string | string[] | undefined>;

export interface VerifyWebhookOptions {
  now?: Date;
  /** Oldest signature to accept, in seconds. Default 300. */
  toleranceSeconds?: number;
  /**
   * The header to read when you pass all the request headers: the server's
   * `webhookFormat.signatureHeader`. Default `x-codevibe-signature`.
   */
  header?: string;
}

function signatureValue(
  source: string | string[] | SignatureHeaders | null | undefined,
  name: string,
): string | null {
  if (source === null || source === undefined) return null;
  if (typeof source === 'string') return source;
  if (Array.isArray(source)) return source.join(',');
  if (typeof (source as { get?: unknown }).get === 'function') {
    return (source as { get(name: string): string | null }).get(name);
  }
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (key.toLowerCase() !== wanted) continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.join(',');
  }
  return null;
}

/**
 * Checks a delivery on the receiving side. Pass the signature header's value, or all the
 * request headers and, when the server sets `webhookFormat.signatureHeader`, its name as
 * `options.header`. Rejects signatures older than `toleranceSeconds` to stop replays.
 */
export function verifyWebhook(
  secret: string,
  header: string | string[] | SignatureHeaders | null | undefined,
  body: string,
  options: VerifyWebhookOptions = {},
): boolean {
  const value = signatureValue(header, options.header ?? SIGNATURE_HEADER);
  if (!value) return false;
  const parts = new Map(
    value.split(',').map((part) => {
      const at = part.indexOf('=');
      return [part.slice(0, at).trim(), part.slice(at + 1).trim()] as const;
    }),
  );
  const t = Number(parts.get('t'));
  const v1 = parts.get('v1');
  if (!Number.isInteger(t) || !v1) return false;
  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (Math.abs(now - t) > (options.toleranceSeconds ?? 300)) return false;
  return constantTimeEqual(v1, hmacSha256Hex(secret, `${t}.${body}`));
}

/**
 * Targets that receive a workspace's events: the static `webhooks` for the default workspace,
 * plus whatever `webhookTargets` returns for it.
 */
export async function webhookTargetsFor(
  rt: Runtime,
  workspaceId: string,
): Promise<WebhookTarget[]> {
  const fixed = workspaceId === DEFAULT_WORKSPACE ? rt.webhooks : [];
  const own = rt.webhookTargets ? await rt.webhookTargets(workspaceId) : [];
  return [...fixed, ...own];
}

/** The receiver answered, but not with a 2xx status. */
export class WebhookStatusError extends Error {
  constructor(
    readonly host: string,
    readonly status: number,
  ) {
    super(`Webhook ${host} answered ${status}`);
    this.name = 'WebhookStatusError';
  }
}

/**
 * Posts one delivery. Returns the receiver's status, or null when the workspace no longer has
 * a target with this URL (it was removed or turned off), in which case nothing is sent.
 */
export async function deliverWebhook(rt: Runtime, payload: WebhookPayload): Promise<number | null> {
  const targets = await webhookTargetsFor(rt, payload.workspaceId ?? DEFAULT_WORKSPACE);
  const target = targets.find((w) => w.url === payload.url);
  if (!target) return null;
  if (target.secret.length < 16) throw new Error(`Webhook secret for ${target.url} is too short`);
  const url = checkWebhookUrl(payload.url, rt.webhookSecurity);
  const address = await resolveWebhookAddress(url, rt.webhookSecurity);
  const timestamp = Math.floor(rt.clock.now().getTime() / 1000);
  const format = rt.webhookFormat;
  const headers = {
    'content-type': 'application/json',
    'user-agent': format.userAgent,
    [format.deliveryHeader]: payload.deliveryId,
    [format.signatureHeader]: signWebhook(target.secret, payload.body, timestamp),
  };
  let status: number;
  if (rt.fetch) {
    const response = await rt.fetch(payload.url, {
      method: 'POST',
      headers,
      body: payload.body,
      signal: AbortSignal.timeout(TOTAL_TIMEOUT_MS),
      redirect: 'manual',
    });
    status = response.status;
    await response.body?.cancel().catch(() => undefined);
  } else {
    status = await pinnedPost({
      url,
      address,
      headers,
      body: payload.body,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
      totalTimeoutMs: TOTAL_TIMEOUT_MS,
      maxResponseBytes: MAX_RESPONSE_BYTES,
    });
  }
  if (status < 200 || status >= 300) throw new WebhookStatusError(url.host, status);
  return status;
}

function eventOf(body: string): string {
  try {
    const type = (JSON.parse(body) as { type?: unknown }).type;
    return typeof type === 'string' ? type : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Delivers once and describes what happened, without throwing for a failed delivery.
 * `retryAt` is when the caller will try again, if it will.
 */
export async function attemptWebhook(
  rt: Runtime,
  payload: WebhookPayload,
  attempt: number,
  retryAt: Date | null,
): Promise<{ report: WebhookDeliveryReport; error: unknown }> {
  const at = rt.clock.now();
  const started = Date.now();
  let status: number | null = null;
  let outcome: WebhookDeliveryReport['outcome'];
  let error: unknown = null;
  try {
    status = await deliverWebhook(rt, payload);
    outcome = status === null ? 'skipped' : 'delivered';
  } catch (err) {
    error = err;
    outcome = 'failed';
    if (err instanceof WebhookStatusError) status = err.status;
  }
  const report: WebhookDeliveryReport = {
    deliveryId: payload.deliveryId,
    workspaceId: payload.workspaceId ?? DEFAULT_WORKSPACE,
    url: payload.url,
    event: payload.event ?? eventOf(payload.body),
    envelopeId: payload.envelopeId ?? null,
    recipientId: payload.recipientId ?? null,
    body: payload.body,
    attempt,
    outcome,
    status,
    error: error === null ? null : error instanceof Error ? error.message : String(error),
    retryAt: outcome === 'failed' ? retryAt : null,
    at,
    durationMs: Date.now() - started,
  };
  return { report, error };
}

/** Hands a report to `onWebhookDelivery`; a failing hook is logged, never thrown. */
export async function reportWebhook(rt: Runtime, report: WebhookDeliveryReport): Promise<void> {
  if (!rt.onWebhookDelivery) return;
  try {
    await rt.onWebhookDelivery(report);
  } catch (err) {
    rt.logger.error('onWebhookDelivery failed', {
      delivery: report.deliveryId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
