import type { SealVerificationStatus } from '@/lib/seal-service';
import type { Plan } from '@/lib/plans';
import type { SealAccount, SealKey, SealLogEntry, SealStore } from './service';

export interface MemorySealAccount {
  status: SealVerificationStatus | null;
  internal: boolean;
  organisationName: string | null;
  plan: Plan;
  credits: number;
}

/** The name of an account whose verification stands: approved, or one of Codevibe's own. */
const approvedName = (account: MemorySealAccount | undefined) =>
  account && (account.status === 'approved' || account.internal) ? account.organisationName : null;

/**
 * The seal service's records in memory, with the same rules as the PostgreSQL store: one
 * seal per account and request id, and a balance that never goes below zero. For tests and
 * for trying the service without a database.
 */
export function memorySealStore() {
  const keys = new Map<string, SealKey>();
  const accounts = new Map<string, MemorySealAccount>();
  const log: (SealLogEntry & { apiKeyId: string; billed: boolean; signedDigest: string })[] = [];

  const store: SealStore = {
    async findKey(keyHash) {
      return keys.get(keyHash) ?? null;
    },
    async account(accountId): Promise<SealAccount> {
      return (
        accounts.get(accountId) ?? {
          status: null,
          internal: false,
          organisationName: null,
          plan: 'free',
          credits: 0,
        }
      );
    },
    async findRequest(accountId, requestId) {
      return log.find((e) => e.accountId === accountId && e.requestId === requestId) ?? null;
    },
    async record(seal, now) {
      const existing = log.find(
        (e) => e.accountId === seal.accountId && e.requestId === seal.requestId,
      );
      if (existing) return { outcome: 'exists', entry: existing };
      if (log.some((e) => e.signedDigest === seal.signedDigest)) return { outcome: 'busy' };
      if (seal.charge) {
        const account = accounts.get(seal.accountId);
        if (!account || account.credits < 1) return { outcome: 'no_credits' };
        account.credits -= 1;
      }
      const { charge, ...rest } = seal;
      const entry = { ...rest, billed: charge, loggedAt: now };
      log.push(entry);
      return { outcome: 'recorded', entry };
    },
    async findBySignedDigest(signedDigest) {
      const entry = log.find((e) => e.signedDigest === signedDigest);
      return entry
        ? {
            sealId: entry.sealId,
            sealedFor: entry.sealedFor,
            sealedAt: entry.loggedAt.toISOString(),
            verifiedName: approvedName(accounts.get(entry.accountId)),
          }
        : null;
    },
  };
  return { store, keys, accounts, log };
}
