import 'server-only';
import { memoryRateLimiter, type RateLimiter } from '@codevibe_technology/sign-server';
import { db } from '../db';
import { env } from '../env';
import { isHosted } from '../plans';
import { createSealAdminApi, SEAL_ADMIN_MAX_BODY, type SealAdminResponse } from './admin-http';
import { readLimitedBody, sealCallerAddress } from './runtime';

const holder = globalThis as unknown as { __cvsSealAdminLimiter?: RateLimiter };

/** The admin API of this install: off unless hosted and `SEAL_ADMIN_TOKEN` is set. */
export function sealAdminApi() {
  return createSealAdminApi({
    sql: db(),
    token: isHosted() ? (env().SEAL_ADMIN_TOKEN ?? null) : null,
    limiter: (holder.__cvsSealAdminLimiter ??= memoryRateLimiter({ maxKeys: 10_000 })),
    now: () => new Date(),
  });
}

export async function sealAdminRequest(request: Request) {
  const method: 'GET' | 'POST' = request.method === 'POST' ? 'POST' : 'GET';
  return {
    method,
    authorization: request.headers.get('authorization'),
    address: sealCallerAddress(request.headers),
    query: new URL(request.url).searchParams,
    body: method === 'POST' ? await readLimitedBody(request, SEAL_ADMIN_MAX_BODY) : null,
  };
}

export const sealAdminResponse = (answer: SealAdminResponse) =>
  Response.json(answer.body, {
    status: answer.status,
    headers: { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
  });
