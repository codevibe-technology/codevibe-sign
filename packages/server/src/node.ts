import { serve, type ServerType } from '@hono/node-server';
import type { Hono } from 'hono';
import { localFileStore } from './adapters/files';
import { mailOtpSender, smtpMailer } from './adapters/mail';
import type { SealerOptions, SignServerOptions } from './options';
import { codevibeSealer } from './seal-service';
import { createSignServer, type SignServer } from './server';
import { migrate, postgresStore } from './store/postgres';

export interface ListenOptions {
  port: number;
  hostname?: string;
}

/** Serves a Hono app with Node's HTTP server and resolves once it is listening. */
export function listen(app: Hono, options: ListenOptions): Promise<ServerType> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port: options.port, hostname: options.hostname }, () =>
      resolve(server),
    );
    server.once('error', reject);
  });
}

/** What every standalone seal takes, wherever its key is. */
export interface StandaloneSealDetails {
  reason?: string;
  location?: string;
  tsaUrl?: string;
  tsaRequired?: boolean;
}

/** The server's own certificate, in a PKCS#12 file. */
export interface StandaloneKeyFileSeal extends StandaloneSealDetails {
  p12: Uint8Array;
  passphrase: string;
  service?: undefined;
}

/** The Codevibe seal service instead of a certificate of the server's own. */
export interface StandaloneServiceSeal extends StandaloneSealDetails {
  service: {
    apiKey: string;
    /** Default `https://sign.codevibe.in/api`. */
    url?: string;
    sealedFor?: string;
    /** The service's certificate chain, to start without asking the service for it. */
    certificates?: string[];
    /** Certificates the service sealed with before; files sealed with them still verify. */
    previousCertificates?: string[];
  };
  p12?: undefined;
  passphrase?: undefined;
}

export type StandaloneSeal = StandaloneKeyFileSeal | StandaloneServiceSeal;

/**
 * The `sealer` of a standalone server. With the seal service this reads the service's
 * certificate, so it needs the service to answer once, at start-up.
 */
export async function standaloneSealer(seal: StandaloneSeal): Promise<SealerOptions> {
  if (seal.service === undefined) return seal;
  const { service, ...details } = seal;
  return codevibeSealer({
    ...details,
    apiKey: service.apiKey,
    ...(service.url ? { serviceUrl: service.url } : {}),
    ...(service.sealedFor ? { sealedFor: service.sealedFor } : {}),
    ...(service.certificates ? { certificates: service.certificates } : {}),
    ...(service.previousCertificates ? { previousCertificates: service.previousCertificates } : {}),
  });
}

export interface StandaloneConfig {
  databaseUrl: string;
  filesDir: string;
  smtp: { host: string; port: number; secure: boolean; user?: string; pass?: string; from: string };
  seal: StandaloneSeal;
  apiKeys: string[];
  publicUrl: string;
  /** How often reminders, expiry and retries run. Default 60 seconds. */
  tickIntervalMs?: number;
}

export interface RunningSignServer {
  server: SignServer;
  listen(port: number, host?: string): Promise<void>;
  /** Stops accepting requests, lets in-flight requests and jobs finish, then disconnects. */
  close(): Promise<void>;
}

/**
 * The standalone service: PostgreSQL, files on disk, SMTP email and email OTP. Migrates
 * the database, then runs `tick()` on a timer once listening. `overrides` replaces any
 * of the built adapters or options.
 */
export async function startSignServer(
  config: StandaloneConfig,
  overrides: Partial<SignServerOptions> = {},
): Promise<RunningSignServer> {
  // Before the database is touched: a seal that cannot be set up stops the start cleanly.
  const sealer = overrides.sealer ?? (await standaloneSealer(config.seal));
  const store = postgresStore(config.databaseUrl);
  await migrate(store.sql);
  const mailer = smtpMailer({
    transport: {
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      ...(config.smtp.user
        ? { auth: { user: config.smtp.user, pass: config.smtp.pass ?? '' } }
        : {}),
    },
    from: config.smtp.from,
  });
  const server = createSignServer({
    store,
    files: localFileStore(config.filesDir),
    mailer,
    otp: mailOtpSender(mailer),
    sealer,
    apiKeys: config.apiKeys,
    publicUrl: config.publicUrl,
    effects: 'background',
    ...overrides,
  });

  let http: ServerType | undefined;
  let timer: NodeJS.Timeout | undefined;
  let ticking: Promise<unknown> = Promise.resolve();

  return {
    server,
    async listen(port, host) {
      http = await listen(server.app, { port, ...(host ? { hostname: host } : {}) });
      timer = setInterval(() => {
        ticking = ticking.then(() =>
          server.tick().catch((err: unknown) => {
            console.error('tick failed:', err instanceof Error ? err.message : err);
          }),
        );
      }, config.tickIntervalMs ?? 60_000);
      timer.unref();
    },
    async close() {
      if (timer) clearInterval(timer);
      if (http) {
        const closing = http;
        await new Promise<void>((resolve, reject) =>
          closing.close((err) => (err ? reject(err) : resolve())),
        );
      }
      await ticking;
      await server.idle();
      mailer.close();
      await store.sql.end({ timeout: 5 });
    },
  };
}
