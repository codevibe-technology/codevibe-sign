import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { betterAuth } from 'better-auth';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Auth } from '@/server/auth/auth';
import { authOptions } from '@/server/auth/config';
import { migrateAll } from '@/server/migrate';

const url = process.env.DATABASE_URL;
const APP_URL = 'http://localhost:3000';
const SECRET = 'test-secret-0123456789abcdef0123456789';
const CLIENT_ID = 'client-123.apps.googleusercontent.com';
const CERTS = 'https://www.googleapis.com/oauth2/v3/certs';

/** A stand-in for Google's signing key: tokens are signed and checked for real, only the key is ours. */
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'test-key-1';
const jwk = { ...keys.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };

const b64 = (value: object | Buffer) =>
  (Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))).toString('base64url');

function idToken(claims: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = {
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    sub: `g-${randomUUID()}`,
    email: `g-${randomUUID().slice(0, 8)}@example.com`,
    email_verified: true,
    name: 'Asha Rao',
    iat: now,
    exp: now + 3600,
    ...claims,
  };
  const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: KID })}.${b64(body)}`;
  const signature = createSign('RSA-SHA256').update(input).sign(keys.privateKey);
  return { token: `${input}.${b64(signature)}`, claims: body };
}

describe.skipIf(!url)('Google One Tap sign-in, against PostgreSQL', () => {
  const schema = `web_onetap_${process.pid}_${Date.now()}`;
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let auth: Auth;
  const mail: { email: string; url: string }[] = [];
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create schema ${schema}`);
    sql = postgres(url!, { max: 4, onnotice: () => {}, connection: { search_path: schema } });
    await migrateAll(sql);
    auth = betterAuth(
      authOptions({
        sql,
        appUrl: APP_URL,
        secret: SECRET,
        google: { clientId: CLIENT_ID, clientSecret: 'not-a-real-secret' },
        sendMagicLink: async (email, link) => void mail.push({ email, url: link }),
        sendPasswordReset: async () => undefined,
        passwordChanged: async () => undefined,
      }),
    ) as unknown as Auth;
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop schema ${schema} cascade`);
    await admin?.end();
  });

  /** Posts a token as the browser does, with Google's key list served from our key. */
  function oneTap(token: string) {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
      String(input instanceof Request ? input.url : input).startsWith(CERTS)
        ? Promise.resolve(Response.json({ keys: [jwk] }))
        : realFetch(input, init),
    );
    return auth.handler(
      new Request(`${APP_URL}/api/auth/one-tap/callback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: APP_URL },
        body: JSON.stringify({ idToken: token, callbackURL: '/dashboard' }),
      }),
    );
  }

  const accountsOf = (userId: string) =>
    sql<{ provider_id: string; account_id: string }[]>`
      select provider_id, account_id from auth_accounts where user_id = ${userId}`;

  it('creates the account for a new person, as the Google redirect flow does', async () => {
    const { token, claims } = idToken();
    const response = await oneTap(token);
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie().some((c) => c.startsWith('cvs.session_token='))).toBe(
      true,
    );
    const [user] = await sql<{ id: string; email: string; email_verified: boolean }[]>`
      select id, email, email_verified from auth_users where email = ${claims.email}`;
    expect(user?.email_verified).toBe(true);
    expect(await accountsOf(user!.id)).toEqual([{ provider_id: 'google', account_id: claims.sub }]);
  });

  it('links Google to someone who already signed up by email link, without a second account', async () => {
    const email = `link-${randomUUID().slice(0, 8)}@example.com`;
    await auth.handler(
      new Request(`${APP_URL}/api/auth/sign-in/magic-link`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: APP_URL },
        body: JSON.stringify({ email, callbackURL: '/' }),
      }),
    );
    await auth.handler(new Request(mail.filter((m) => m.email === email).at(-1)!.url));
    const [existing] = await sql<
      { id: string }[]
    >`select id from auth_users where email = ${email}`;

    const { token, claims } = idToken({ email });
    expect((await oneTap(token)).status).toBe(200);
    const users = await sql`select id from auth_users where email = ${email}`;
    expect(users).toHaveLength(1);
    expect(await accountsOf(existing!.id)).toEqual([
      { provider_id: 'google', account_id: claims.sub },
    ]);
  });

  it.each([
    ['for another app (wrong audience)', { aud: 'someone-else.apps.googleusercontent.com' }],
    ['from another issuer', { iss: 'https://evil.example.com' }],
    ['that has expired', { exp: Math.floor(Date.now() / 1000) - 60 }],
  ])('refuses a token %s and signs no one in', async (_, claims) => {
    const { token, claims: sent } = idToken(claims);
    const response = await oneTap(token);
    expect(response.status).toBe(400);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await sql`select id from auth_users where email = ${sent.email}`).toHaveLength(0);
  });

  it('refuses a token whose signature does not match', async () => {
    const { token, claims } = idToken();
    const [head, body] = token.split('.');
    const forged = `${head}.${body}.${b64(Buffer.alloc(256, 1))}`;
    expect((await oneTap(forged)).status).toBe(400);
    expect(await sql`select id from auth_users where email = ${claims.email}`).toHaveLength(0);
  });

  it('refuses a landing page on another site and accepts our own', async () => {
    // The library skips this check under a test runner; switch it back on, as in production.
    const options = authOptions({
      sql,
      appUrl: APP_URL,
      secret: SECRET,
      google: { clientId: CLIENT_ID, clientSecret: 'not-a-real-secret' },
      sendMagicLink: async () => undefined,
      sendPasswordReset: async () => undefined,
      passwordChanged: async () => undefined,
    });
    const strict = betterAuth({
      ...options,
      advanced: { ...options.advanced, disableOriginCheck: false },
    }) as unknown as Auth;
    const { token } = idToken();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ keys: [jwk] }));
    const response = await strict.handler(
      new Request(`${APP_URL}/api/auth/one-tap/callback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: APP_URL },
        body: JSON.stringify({ idToken: token, callbackURL: 'https://evil.example.com/' }),
      }),
    );
    expect(response.status).toBe(403);
    const ours = await strict.handler(
      new Request(`${APP_URL}/api/auth/one-tap/callback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: APP_URL },
        body: JSON.stringify({ idToken: idToken().token, callbackURL: '/dashboard/acme' }),
      }),
    );
    expect(ours.status).toBe(200);
  });
});
