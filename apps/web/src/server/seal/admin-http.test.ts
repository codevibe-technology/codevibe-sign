import { memoryRateLimiter } from '@codevibe_technology/sign-server';
import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { createSealAdminApi, type SealAdminRequest } from './admin-http';

const TOKEN = 'seal-admin-token-for-tests-0123456789abcdef';
const NOW = new Date('2026-12-05T10:00:00.000Z');

/** A database that fails the test if anything reaches it. */
const noDatabase = new Proxy(() => undefined, {
  apply() {
    throw new Error('the database was reached');
  },
  get() {
    throw new Error('the database was reached');
  },
}) as unknown as postgres.Sql;

const api = (token: string | null = TOKEN) =>
  createSealAdminApi({ sql: noDatabase, token, limiter: memoryRateLimiter(), now: () => NOW });

const request = (overrides: Partial<SealAdminRequest> = {}): SealAdminRequest => ({
  method: 'GET',
  authorization: `Bearer ${TOKEN}`,
  address: '203.0.113.7',
  query: new URLSearchParams(),
  body: null,
  ...overrides,
});

const post = (body: unknown) =>
  request({ method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('the seal admin API', () => {
  it('does not exist while no token is set, even for a caller who guesses one', async () => {
    const off = api(null);
    expect((await off.accounts(request())).status).toBe(404);
    expect((await off.usage(request())).status).toBe(404);
    expect((await off.accounts(request({ authorization: 'Bearer ' }))).status).toBe(404);
  });

  it.each([
    ['no token', null],
    ['a wrong token', `Bearer ${TOKEN.slice(0, -1)}x`],
    ['a longer token', `Bearer ${TOKEN}x`],
    ['another scheme', `Basic ${TOKEN}`],
  ])('refuses %s before anything is read', async (_name, authorization) => {
    const answer = await api().accounts(request({ authorization }));
    expect(answer.status).toBe(401);
    expect(JSON.stringify(answer.body)).not.toContain(TOKEN);
    expect((await api().usage(request({ authorization }))).status).toBe(401);
  });

  it('stops an address that keeps guessing', async () => {
    const guarded = api();
    const guess = () => guarded.accounts(request({ authorization: 'Bearer wrong' }));
    for (let n = 0; n < 10; n += 1) expect((await guess()).status).toBe(401);
    expect((await guess()).status).toBe(429);
  });

  it.each([
    ['text that is not JSON', '{nope'],
    ['an unknown action', { action: 'delete', target: 'acme', decidedBy: 'ops' }],
    ['no target', { action: 'approve', decidedBy: 'ops' }],
    ['nobody deciding', { action: 'approve', target: 'acme' }],
    ['an extra field', { action: 'approve', target: 'acme', decidedBy: 'ops', status: 'approved' }],
    [
      'credits that are not a whole number',
      { action: 'grant_credits', target: 'acme', decidedBy: 'ops', credits: 1.5 },
    ],
    [
      'credits below one',
      { action: 'grant_credits', target: 'acme', decidedBy: 'ops', credits: 0 },
    ],
    ['internal without a yes or no', { action: 'internal', target: 'acme', decidedBy: 'ops' }],
    [
      'a note that is too long',
      { action: 'reject', target: 'acme', decidedBy: 'ops', note: 'x'.repeat(501) },
    ],
  ])('refuses %s without touching the database', async (_name, body) => {
    const answer = await api().accounts(post(body));
    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ error: 'invalid' });
  });

  it('refuses a body over the limit', async () => {
    const answer = await api().accounts(request({ method: 'POST', body: null }));
    expect(answer.status).toBe(413);
  });

  it('hides the reason when the database fails', async () => {
    const answer = await api().accounts(request());
    expect(answer.status).toBe(500);
    expect(JSON.stringify(answer.body)).not.toContain('database was reached');
  });
});
