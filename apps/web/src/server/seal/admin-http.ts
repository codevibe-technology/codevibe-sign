import 'server-only';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { RateLimiter } from '@codevibe_technology/sign-server';
import { z } from 'zod';
import type postgres from 'postgres';
import {
  decideSealVerification,
  grantSealCreditsByOperator,
  listSealAccounts,
  SealAdminError,
  sealUsageByDay,
  setSealInternal,
} from './admin';

/**
 * The operator's seal admin API: the verification queue, decisions and usage, for a private
 * dashboard or a script. It exists only while `SEAL_ADMIN_TOKEN` is set, takes that token as
 * a bearer credential, and every change it makes is written to the audit log with the name
 * the caller gives in `decidedBy`.
 */
export interface SealAdminDeps {
  sql: postgres.Sql;
  /** The configured token; null means the API is off and every route answers 404. */
  token: string | null;
  limiter: RateLimiter;
  now: () => Date;
}

export interface SealAdminRequest {
  method: 'GET' | 'POST';
  authorization: string | null;
  address: string | null;
  /** Query parameters of a GET. */
  query: URLSearchParams;
  /** Raw body of a POST; null when it was too large. */
  body: string | null;
}

export interface SealAdminResponse {
  status: number;
  body: unknown;
}

export const SEAL_ADMIN_MAX_BODY = 4096;
const WINDOW_MS = 10 * 60_000;
const BAD_TOKENS_PER_WINDOW = 10;
const REQUESTS_PER_WINDOW = 600;

const digest = (value: string) => createHash('sha256').update(value).digest();

const refuse = (status: number, error: string, message: string): SealAdminResponse => ({
  status,
  body: { error, message },
});

const target = z.string().trim().min(1).max(254);
const decidedBy = z.string().trim().min(1).max(120);
const note = z.string().max(500).nullish();

const action = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.enum(['approve', 'reject', 'suspend', 'reinstate']),
    target,
    decidedBy,
    note,
  }),
  z.strictObject({
    action: z.literal('internal'),
    target,
    decidedBy,
    internal: z.boolean(),
    name: z.string().max(160).nullish(),
  }),
  z.strictObject({
    action: z.literal('grant_credits'),
    target,
    decidedBy,
    credits: z.number().int().min(1).max(1_000_000),
    note,
  }),
]);

export function createSealAdminApi(deps: SealAdminDeps) {
  /** Null when the caller holds the token; otherwise the refusal. */
  async function gate(request: SealAdminRequest): Promise<SealAdminResponse | null> {
    if (!deps.token) return refuse(404, 'not_found', 'Not found');
    const who = request.address ?? 'unknown';
    const presented = /^Bearer\s+(\S+)\s*$/i.exec(request.authorization ?? '')?.[1] ?? '';
    // Both sides hashed first, so the comparison takes the same time whatever was sent.
    if (!timingSafeEqual(digest(presented), digest(deps.token))) {
      const bad = await deps.limiter.hit(
        `seal-admin:bad:${who}`,
        BAD_TOKENS_PER_WINDOW,
        WINDOW_MS,
        deps.now(),
      );
      return bad.allowed
        ? refuse(401, 'unauthorized', 'Send the seal admin token as Authorization: Bearer.')
        : refuse(429, 'rate_limited', 'Too many attempts. Wait ten minutes.');
    }
    const used = await deps.limiter.hit(
      `seal-admin:${who}`,
      REQUESTS_PER_WINDOW,
      WINDOW_MS,
      deps.now(),
    );
    return used.allowed ? null : refuse(429, 'rate_limited', 'Too many requests. Wait a little.');
  }

  async function guarded(work: () => Promise<unknown>): Promise<SealAdminResponse> {
    try {
      return { status: 200, body: await work() };
    } catch (err) {
      if (err instanceof SealAdminError) {
        const status = err.code === 'not_found' ? 404 : err.code === 'conflict' ? 409 : 400;
        return refuse(status, err.code, err.message);
      }
      console.error('[seal admin] failed', err instanceof Error ? err.message : err);
      return refuse(500, 'internal', 'Something went wrong. Nothing was changed.');
    }
  }

  return {
    /** `GET` lists accounts (`?status=pending` is the queue); `POST` makes one change. */
    async accounts(request: SealAdminRequest): Promise<SealAdminResponse> {
      const refused = await gate(request);
      if (refused) return refused;
      if (request.method === 'GET') {
        return guarded(async () => ({
          accounts: await listSealAccounts(deps.sql, {
            status: request.query.get('status'),
            limit: Number(request.query.get('limit') ?? 100) || 100,
          }),
        }));
      }
      if (request.body === null) return refuse(413, 'invalid', 'The request body is too large.');
      let json: unknown;
      try {
        json = JSON.parse(request.body);
      } catch {
        return refuse(400, 'invalid', 'The request body is not valid JSON.');
      }
      const parsed = action.safeParse(json);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return refuse(
          400,
          'invalid',
          `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'not valid'}`,
        );
      }
      const input = parsed.data;
      return guarded(async () => {
        if (input.action === 'internal') {
          return setSealInternal(deps.sql, {
            target: input.target,
            internal: input.internal,
            decidedBy: input.decidedBy,
            name: input.name ?? null,
          });
        }
        if (input.action === 'grant_credits') {
          return grantSealCreditsByOperator(deps.sql, {
            target: input.target,
            credits: input.credits,
            decidedBy: input.decidedBy,
            note: input.note ?? null,
          });
        }
        return decideSealVerification(deps.sql, {
          target: input.target,
          decision: input.action,
          decidedBy: input.decidedBy,
          note: input.note ?? null,
        });
      });
    },

    /** `GET ?target=<account>&days=30`: seals per day for one account. */
    async usage(request: SealAdminRequest): Promise<SealAdminResponse> {
      const refused = await gate(request);
      if (refused) return refused;
      return guarded(() =>
        sealUsageByDay(deps.sql, {
          target: request.query.get('target') ?? '',
          days: Number(request.query.get('days') ?? 30) || 30,
        }),
      );
    },
  };
}
