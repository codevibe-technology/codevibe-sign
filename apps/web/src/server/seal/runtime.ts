import 'server-only';
import { addressKey, memoryRateLimiter } from '@codevibe_technology/sign-server';
import { billingConfig } from '../billing/config';
import { clientAddress } from '../client-address';
import { randomId } from '../crypto';
import { db } from '../db';
import { env } from '../env';
import { isHosted } from '../plans';
import { sealKeyHolder } from './key';
import { createSealService, type SealService } from './service';
import { postgresSealStore } from './store';

/**
 * The seal service runs on the hosted cloud only, and only once the operator turns it on
 * (`SEAL_SERVICE=true`). Everywhere else its routes answer 404, like any unknown path.
 */
export const sealServiceEnabled = (): boolean => isHosted() && env().SEAL_SERVICE;

const holder = globalThis as unknown as { __cvsSealService?: SealService };

/** The seal service of this process, built on first use. */
export function sealService(): SealService {
  holder.__cvsSealService ??= createSealService({
    store: postgresSealStore(db()),
    keyHolder: sealKeyHolder,
    limiter: memoryRateLimiter({ maxKeys: 50_000 }),
    now: () => new Date(),
    newSealId: () => randomId('seal'),
    includedPlans: () => {
      try {
        return billingConfig().seal.includedPlans;
      } catch {
        // A broken billing setting must not hand out free seals.
        return [];
      }
    },
    settingsUrl: `${env().APP_URL}/dashboard`,
    log: (message, meta) => console.warn(`[seal] ${message}`, meta),
  });
  return holder.__cvsSealService;
}

/** What a caller is counted by: its IPv4 address or the /64 of its IPv6 address. */
export function sealCallerAddress(headers: Headers): string | null {
  const address = clientAddress(headers);
  return address ? addressKey(address) : null;
}

/** Reads at most `limit` bytes of a request body; null when it is larger. */
export async function readLimitedBody(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > limit) return null;
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** What every route of the service answers where the service does not run. */
export const sealNotFound = () =>
  Response.json(
    { error: { code: 'NOT_FOUND', message: 'Not found' } },
    { status: 404, headers: { 'cache-control': 'no-store' } },
  );
