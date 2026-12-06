import {
  cryptoRandom,
  randomIds,
  systemClock,
  type Clock,
  type FileStore,
  type Hasher,
  type IdGenerator,
  type Mailer,
  type OtpSender,
  type RandomSource,
} from '@codevibe_technology/sign-core';
import { randomBytes, X509Certificate } from 'node:crypto';
import { nodeHasher } from '../crypto';
import type { PdfEngine, SealKey, SealTrust } from '../engine';
import { consoleLogger, type Logger } from '../errors';
import type { EsignOptions } from '../esign/types';
import { normalizeApiKeys, type StoredApiKey } from '../http/auth';
import { redactingLogger } from '../http/redact';
import { memoryRateLimiter, type RateLimiter } from '../http/rate-limit';
import type {
  EnvelopeChange,
  Limits,
  SealerOptions,
  SignServerOptions,
  WebhookDeliveryReport,
  WebhookTarget,
} from '../options';
import type { ServerStore, TemplateStore } from '../store/types';
import type { Principal } from '../tenancy';
import { defaultTemplates, type MailTemplates, type WorkspaceMail } from '../templates';
import { checkWebhookUrl, type WebhookSecurity } from './webhook-guard';
import { resolveWebhookFormat, type ResolvedWebhookFormat } from './webhooks';

export interface Runtime {
  store: ServerStore;
  /** Absent when neither the options nor the store provide one. */
  templateStore?: TemplateStore;
  /** Uploaded files being verified right now; see `maxConcurrentVerifications`. */
  verifying: { count: number };
  files: FileStore;
  mailer: Mailer;
  otp: OtpSender;
  pdf: PdfEngine;
  clock: Clock;
  ids: IdGenerator;
  hasher: Hasher;
  random: RandomSource;
  limiter: RateLimiter;
  logger: Logger;
  /** Set only when the integrator passed `fetch`; otherwise webhooks use a pinned connection. */
  fetch?: typeof fetch;
  webhookSecurity: WebhookSecurity;
  limits: Required<Limits>;
  webhooks: WebhookTarget[];
  templates: MailTemplates;
  workspaceMail?: (workspaceId: string) => Promise<WorkspaceMail | null>;
  certificateNote?: (workspaceId: string) => Promise<string | null>;
  certificateDetails?: SignServerOptions['certificateDetails'];
  certificateBrand?: SignServerOptions['certificateBrand'];
  sealLog?: SignServerOptions['sealLog'];
  timeZone?: string;
  workspaceTimeZone?: (workspaceId: string) => Promise<string | null>;
  apiKeys: StoredApiKey[];
  authenticate?: (request: Request) => Promise<Principal | null>;
  webhookTargets?: (workspaceId: string) => Promise<WebhookTarget[]>;
  onWebhookDelivery?: (report: WebhookDeliveryReport) => void | Promise<void>;
  webhookFormat: ResolvedWebhookFormat;
  /** When webhook jobs run; the same as `effects` unless `webhookEffects` was set. */
  webhookEffects: 'await' | 'background' | 'queue';
  onEnvelopeChange?: (change: EnvelopeChange) => void | Promise<void>;
  esign?: EsignOptions;
  /** Base URL of the server, without a trailing slash. */
  publicUrl: string;
  /** Prefix of every route and cookie path, without a trailing slash; empty by default. */
  basePath: string;
  sealer: SealKey & {
    reason: string;
    location: string;
    allowWeakKey: boolean;
    tsaUrl?: string;
    tsaRequired?: boolean;
  };
  /** What a sealed file must be signed by to verify; empty when the engine cannot tell. */
  sealTrust: SealTrust | null;
  signingUrl: (token: string) => string;
  /** Where `GET /sign/:token` sends the browser once the token is in its cookie. */
  signingPageUrl: string;
  /** Cookies get `Secure` when the public URL is https. */
  secureCookies: boolean;
  sessionSecret: string;
  tokenTtlMs: number;
  trustProxy: boolean;
  trustedProxyHops: number;
  effects: 'await' | 'background';
  /** Background job runs still going, so shutdown can wait for them. */
  inflight: Set<Promise<unknown>>;
}

const DEFAULT_LIMITS: Required<Limits> = {
  maxPdfBytes: 20 * 1024 * 1024,
  maxRequestBytes: 50 * 1024 * 1024,
  maxDocuments: 20,
  envelopesPerMinute: 60,
  signerRequestsPerMinute: 60,
  ipRequestsPerMinute: 120,
  otpSendsPer15Minutes: 5,
  otpCodesPerRecipient: 10,
  maxAttachmentBytes: 10 * 1024 * 1024,
  verifyPer10Minutes: 30,
  verifySharedPer10Minutes: 300,
  verifyUnknownPer10Minutes: 10,
  verifyUnknownSharedPer10Minutes: 60,
  maxConcurrentVerifications: 4,
};

/** A certificate given as PEM or DER, as DER. */
function certificateBytes(value: string | Uint8Array): Uint8Array {
  if (typeof value !== 'string') return value;
  try {
    return new Uint8Array(new X509Certificate(value).raw);
  } catch {
    throw new Error('sealer.certificates holds something that is not a certificate');
  }
}

/**
 * Where the seal key is. With an external signer the certificates come from the options, so
 * the chain checked at start-up is the chain every seal carries, and nothing has to be
 * asked of the signer before there is a document to seal.
 */
function sealKey(sealer: SealerOptions): { key: SealKey; chain: Uint8Array[] | null } {
  const hasFile = sealer.p12 !== undefined || sealer.passphrase !== undefined;
  const hasSigner = sealer.signer !== undefined || sealer.certificates !== undefined;
  if (hasFile === hasSigner) {
    throw new Error('sealer needs either p12 and passphrase, or signer and certificates');
  }
  if (sealer.signer === undefined) {
    if (sealer.p12 === undefined || sealer.passphrase === undefined) {
      throw new Error('sealer needs both p12 and passphrase');
    }
    return { key: { p12: sealer.p12, passphrase: sealer.passphrase }, chain: null };
  }
  const { signer, certificates } = sealer;
  if (typeof signer.sign !== 'function') throw new Error('sealer.signer needs a sign function');
  if (!Array.isArray(certificates) || certificates.length === 0) {
    throw new Error('sealer.certificates needs the seal certificate of sealer.signer');
  }
  const chain = certificates.map(certificateBytes);
  return {
    key: {
      signer: {
        kind: signer.kind,
        certificateChain: async () => chain,
        sign: (data) => signer.sign(data),
        ...(typeof signer.signDocumentDigest === 'function'
          ? { signDocumentDigest: (sha256: Uint8Array) => signer.signDocumentDigest!(sha256) }
          : {}),
      },
    },
    chain,
  };
}

/**
 * Opens the seal key once at start-up, so a missing, weak or expired key stops the server
 * instead of the first completion, and learns the certificate sealed files must carry.
 */
function sealTrust(
  options: SignServerOptions,
  pdf: PdfEngine,
  chain: Uint8Array[] | null,
): SealTrust | null {
  if (!pdf.sealCertificate) return null;
  const allowWeakKey = options.sealer.allowWeakKey ?? false;
  const { sha256 } = pdf.sealCertificate(
    chain
      ? { certificates: chain, allowWeakKey }
      : { p12: options.sealer.p12!, passphrase: options.sealer.passphrase!, allowWeakKey },
  );
  const extra = options.sealer.trust ?? {};
  return { ...extra, fingerprints: [sha256, ...(extra.fingerprints ?? [])] };
}

function normalizeBasePath(value: string | undefined): string {
  const path = (value ?? '').replace(/\/+$/, '');
  if (path !== '' && !/^(\/[A-Za-z0-9._~-]+)+$/.test(path)) {
    throw new Error('basePath must look like /api');
  }
  return path;
}

/** The shortest `esign.pollIntervalMs`: a provider is asked about a request at most this often. */
export const MIN_POLL_INTERVAL_MS = 30_000;

function checkedEsign(esign: EsignOptions): EsignOptions {
  const { pollIntervalMs, pollBatch } = esign;
  if (
    pollIntervalMs !== undefined &&
    !(Number.isInteger(pollIntervalMs) && pollIntervalMs >= MIN_POLL_INTERVAL_MS)
  ) {
    throw new Error(
      `esign.pollIntervalMs must be a whole number of milliseconds, at least ${MIN_POLL_INTERVAL_MS}`,
    );
  }
  if (pollBatch !== undefined && !(Number.isInteger(pollBatch) && pollBatch >= 1)) {
    throw new Error('esign.pollBatch must be a whole number, at least 1');
  }
  return esign;
}

function proxyHops(value: number | undefined): number {
  const hops = value ?? 1;
  if (!Number.isInteger(hops) || hops < 1 || hops > 20) {
    throw new Error('trustedProxyHops must be a whole number from 1 to 20');
  }
  return hops;
}

function checkedTimeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
  } catch {
    throw new Error(`timeZone "${timeZone}" is not known. Use an IANA name such as Asia/Kolkata.`);
  }
  return timeZone;
}

function checkedWebhookEffects(
  value: SignServerOptions['webhookEffects'],
  effects: 'await' | 'background',
): Runtime['webhookEffects'] {
  if (value === undefined) return effects;
  if (value !== 'await' && value !== 'background' && value !== 'queue') {
    throw new Error('webhookEffects must be await, background or queue');
  }
  return value;
}

export function createRuntime(options: SignServerOptions, pdf: PdfEngine): Runtime {
  const publicUrl = options.publicUrl.replace(/\/+$/, '');
  const basePath = normalizeBasePath(options.basePath);
  if (!/^https?:\/\//.test(publicUrl)) throw new Error('publicUrl must be an http(s) URL');
  const webhookSecurity = options.webhookSecurity ?? {};
  for (const hook of options.webhooks ?? []) {
    try {
      checkWebhookUrl(hook.url, webhookSecurity);
    } catch (err) {
      throw new Error(
        `${err instanceof Error ? err.message : 'Invalid webhook URL'}: ${hook.url}`,
        { cause: err },
      );
    }
    if (hook.secret.length < 16) throw new Error(`Webhook secret for ${hook.url} is too short`);
  }
  const templateStore = options.templateStore ?? options.store.templateStore;
  const seal = sealKey(options.sealer);
  return {
    store: options.store,
    ...(templateStore ? { templateStore } : {}),
    verifying: { count: 0 },
    files: options.files,
    mailer: options.mailer,
    otp: options.otp,
    pdf,
    clock: options.clock ?? systemClock,
    ids: options.ids ?? randomIds,
    hasher: options.hasher ?? nodeHasher,
    random: options.random ?? cryptoRandom,
    limiter: options.rateLimiter ?? memoryRateLimiter(),
    logger: redactingLogger(options.logger ?? consoleLogger),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    webhookSecurity,
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    webhooks: options.webhooks ?? [],
    templates: { ...defaultTemplates, ...options.templates },
    ...(options.workspaceMail ? { workspaceMail: options.workspaceMail } : {}),
    ...(options.certificateNote ? { certificateNote: options.certificateNote } : {}),
    ...(options.certificateDetails ? { certificateDetails: options.certificateDetails } : {}),
    ...(options.certificateBrand ? { certificateBrand: options.certificateBrand } : {}),
    ...(options.sealLog ? { sealLog: options.sealLog } : {}),
    ...(options.timeZone ? { timeZone: checkedTimeZone(options.timeZone) } : {}),
    ...(options.workspaceTimeZone ? { workspaceTimeZone: options.workspaceTimeZone } : {}),
    apiKeys: normalizeApiKeys(options.apiKeys, options.authenticate !== undefined),
    ...(options.authenticate ? { authenticate: options.authenticate } : {}),
    ...(options.webhookTargets ? { webhookTargets: options.webhookTargets } : {}),
    ...(options.onWebhookDelivery ? { onWebhookDelivery: options.onWebhookDelivery } : {}),
    webhookFormat: resolveWebhookFormat(options.webhookFormat),
    webhookEffects: checkedWebhookEffects(options.webhookEffects, options.effects ?? 'await'),
    ...(options.onEnvelopeChange ? { onEnvelopeChange: options.onEnvelopeChange } : {}),
    ...(options.esign ? { esign: checkedEsign(options.esign) } : {}),
    publicUrl,
    basePath,
    sealer: {
      ...seal.key,
      reason: options.sealer.reason ?? 'Signed and sealed by Codevibe Sign',
      location: options.sealer.location ?? '',
      allowWeakKey: options.sealer.allowWeakKey ?? false,
      ...(options.sealer.tsaUrl ? { tsaUrl: options.sealer.tsaUrl } : {}),
      ...(options.sealer.tsaRequired !== undefined
        ? { tsaRequired: options.sealer.tsaRequired }
        : {}),
    },
    sealTrust: sealTrust(options, pdf, seal.chain),
    signingUrl: options.signingUrl ?? ((token) => `${publicUrl}${basePath}/sign/${token}`),
    signingPageUrl: options.signingPageUrl ?? `${publicUrl}/sign`,
    secureCookies: publicUrl.startsWith('https:'),
    sessionSecret: options.sessionSecret ?? randomBytes(32).toString('hex'),
    tokenTtlMs: (options.tokenTtlDays ?? 30) * 86_400_000,
    trustProxy: options.trustProxy ?? false,
    trustedProxyHops: proxyHops(options.trustedProxyHops),
    effects: options.effects ?? 'await',
    inflight: new Set(),
  };
}
