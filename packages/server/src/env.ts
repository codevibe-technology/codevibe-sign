import { SignError } from '@codevibe_technology/sign-core';
import type { StandaloneConfig, StandaloneServiceSeal } from './node';
import { SEALED_FOR_MAX, sealServiceBase } from './seal-service';

export interface EnvConfig {
  server: StandaloneConfig;
  /** Read the client IP from `X-Forwarded-For`; only behind a proxy you control. */
  trustProxy: boolean;
  /** Proxies in front of the server that append to `X-Forwarded-For`. */
  trustedProxyHops: number;
  /** IANA zone for the dates printed on signed documents; UTC when not set. */
  timeZone?: string;
  port: number;
  host: string;
}

export type EnvVars = Record<string, string | undefined>;

const MIN_API_KEY_LENGTH = 32;

/** Reads and validates every variable, then reports all problems at once by variable name. */
export function configFromEnv(env: EnvVars): EnvConfig {
  const problems: string[] = [];

  function need(name: string): string {
    const value = env[name]?.trim();
    if (!value) {
      problems.push(`${name} is required`);
      return '';
    }
    return value;
  }

  function integer(name: string, fallback: number, min: number, max: number): number {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be a whole number from ${min} to ${max}`);
      return fallback;
    }
    return value;
  }

  const databaseUrl = need('DATABASE_URL');
  if (databaseUrl && !/^postgres(ql)?:\/\//.test(databaseUrl)) {
    problems.push('DATABASE_URL must be a postgres:// or postgresql:// URL');
  }

  const publicUrl = need('PUBLIC_URL').replace(/\/+$/, '');
  if (publicUrl) {
    let url: URL | undefined;
    try {
      url = new URL(publicUrl);
    } catch {
      problems.push('PUBLIC_URL must be an absolute URL');
    }
    const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url && url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
      problems.push('PUBLIC_URL must use https (http is allowed only for localhost)');
    }
  }

  const smtpPort = integer('SMTP_PORT', 587, 1, 65535);
  const smtpUser = env.SMTP_USER?.trim() || undefined;
  const smtpPass = env.SMTP_PASS || undefined;
  if (Boolean(smtpUser) !== Boolean(smtpPass)) {
    problems.push('SMTP_USER and SMTP_PASS must be set together');
  }
  const secureRaw = env.SMTP_SECURE?.trim().toLowerCase();
  if (secureRaw && secureRaw !== 'true' && secureRaw !== 'false') {
    problems.push('SMTP_SECURE must be true or false');
  }
  const smtp: StandaloneConfig['smtp'] = {
    host: need('SMTP_HOST'),
    port: smtpPort,
    secure: secureRaw ? secureRaw === 'true' : smtpPort === 465,
    from: need('SMTP_FROM'),
  };
  if (smtpUser && smtpPass) {
    smtp.user = smtpUser;
    smtp.pass = smtpPass;
  }

  // Either a certificate of this server's own, or the Codevibe seal service: never both, so
  // there is no second key a seal could quietly fall back to.
  const serviceKey = env.CODEVIBE_SEAL_API_KEY?.trim() || undefined;
  let p12 = new Uint8Array();
  let passphrase: string | undefined;
  let service: StandaloneServiceSeal['service'] | undefined;
  if (serviceKey) {
    if (env.SEAL_P12_BASE64?.trim()) {
      problems.push(
        'Set either SEAL_P12_BASE64 (your own certificate) or CODEVIBE_SEAL_API_KEY (the Codevibe seal service), not both',
      );
    }
    if (serviceKey.length < MIN_API_KEY_LENGTH || /\s/.test(serviceKey)) {
      problems.push('CODEVIBE_SEAL_API_KEY must be a Codevibe Sign API key with the seal scope');
    }
    const url = env.CODEVIBE_SEAL_URL?.trim() || undefined;
    if (url) {
      try {
        sealServiceBase(url);
      } catch {
        problems.push('CODEVIBE_SEAL_URL must be an https:// URL');
      }
    }
    const sealedFor = env.CODEVIBE_SEAL_FOR?.replace(/\s+/g, ' ').trim() || undefined;
    if (sealedFor && sealedFor.length > SEALED_FOR_MAX) {
      problems.push(`CODEVIBE_SEAL_FOR must be ${SEALED_FOR_MAX} characters or fewer`);
    }
    const pemBundle = (name: string, what: string): string[] | undefined => {
      const raw = env[name]?.replace(/\s+/g, '');
      if (!raw) return undefined;
      const bundle = /^[A-Za-z0-9+/]+={0,2}$/.test(raw)
        ? Buffer.from(raw, 'base64').toString('utf8')
        : '';
      const found =
        bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
      if (found.length === 0) problems.push(`${name} must be base64 of ${what} in PEM form`);
      return found;
    };
    const certificates = pemBundle('CODEVIBE_SEAL_CERTIFICATES_BASE64', 'the seal certificate');
    // Certificates the service sealed with before: files sealed then still verify here.
    const previousCertificates = pemBundle(
      'CODEVIBE_SEAL_PREVIOUS_CERTIFICATES_BASE64',
      'the earlier seal certificates',
    );
    service = {
      apiKey: serviceKey,
      ...(url ? { url } : {}),
      ...(sealedFor ? { sealedFor } : {}),
      ...(certificates && certificates.length > 0 ? { certificates } : {}),
      ...(previousCertificates && previousCertificates.length > 0 ? { previousCertificates } : {}),
    };
  } else {
    const p12Base64 = need('SEAL_P12_BASE64').replace(/\s+/g, '');
    if (p12Base64) {
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(p12Base64)) {
        problems.push('SEAL_P12_BASE64 must be base64');
      } else {
        p12 = new Uint8Array(Buffer.from(p12Base64, 'base64'));
      }
    }
    passphrase = env.SEAL_P12_PASSPHRASE;
    if (passphrase === undefined) problems.push('SEAL_P12_PASSPHRASE is required');
  }

  const tsaUrl = env.SEAL_TSA_URL?.trim() || undefined;
  if (tsaUrl && !/^https?:\/\/[^\s/]+/i.test(tsaUrl)) {
    problems.push('SEAL_TSA_URL must be an http:// or https:// URL');
  }
  const tsaRequiredRaw = env.SEAL_TSA_REQUIRED?.trim().toLowerCase();
  if (tsaRequiredRaw && tsaRequiredRaw !== 'true' && tsaRequiredRaw !== 'false') {
    problems.push('SEAL_TSA_REQUIRED must be true or false');
  }

  const apiKeys = need('API_KEYS')
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key !== '');
  if (env.API_KEYS?.trim() && apiKeys.length === 0) problems.push('API_KEYS has no keys');
  if (apiKeys.some((key) => key.length < MIN_API_KEY_LENGTH)) {
    problems.push(`Each key in API_KEYS must be at least ${MIN_API_KEY_LENGTH} characters`);
  }

  const tickSeconds = integer('TICK_INTERVAL_SECONDS', 60, 5, 3600);

  const trustRaw = env.TRUST_PROXY?.trim().toLowerCase();
  if (trustRaw && trustRaw !== 'true' && trustRaw !== 'false') {
    problems.push('TRUST_PROXY must be true or false');
  }

  const trustedProxyHops = integer('TRUSTED_PROXY_HOPS', 1, 1, 20);

  const timeZone = env.TIME_ZONE?.trim() || undefined;
  if (timeZone) {
    try {
      new Intl.DateTimeFormat('en-GB', { timeZone });
    } catch {
      problems.push('TIME_ZONE must be an IANA time zone, for example Asia/Kolkata');
    }
  }

  const port = integer('PORT', 3000, 1, 65535);
  const host = env.HOST?.trim() || '0.0.0.0';

  if (problems.length > 0) {
    throw new SignError('VALIDATION', `Invalid configuration:\n- ${problems.join('\n- ')}`, {
      problems,
    });
  }

  const seal: StandaloneConfig['seal'] = service
    ? { service }
    : { p12, passphrase: passphrase ?? '' };
  const reason = env.SEAL_REASON?.trim();
  const location = env.SEAL_LOCATION?.trim();
  if (reason) seal.reason = reason;
  if (location) seal.location = location;
  if (tsaUrl) {
    seal.tsaUrl = tsaUrl;
    seal.tsaRequired = tsaRequiredRaw !== 'false';
  }

  return {
    server: {
      databaseUrl,
      filesDir: env.FILES_DIR?.trim() || '/data/files',
      smtp,
      seal,
      apiKeys,
      publicUrl,
      tickIntervalMs: tickSeconds * 1000,
    },
    trustProxy: trustRaw === 'true',
    trustedProxyHops,
    ...(timeZone ? { timeZone } : {}),
    port,
    host,
  };
}
