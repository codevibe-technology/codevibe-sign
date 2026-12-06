import 'server-only';
import type postgres from 'postgres';
import { isPlan } from '@/lib/plans';
import type { SealVerificationStatus } from '@/lib/seal-service';
import { consumeSealCredit } from './credits';
import type { SealLogEntry, SealStore } from './service';

const LAST_USED_RESOLUTION_MS = 60_000;

interface LogRow {
  id: string;
  account_id: string;
  request_id: string;
  digest: string;
  sealed_for: string;
  certificate_sha256: string;
  signature: string;
  logged_at: Date;
}

const toEntry = (row: LogRow): SealLogEntry => ({
  sealId: row.id,
  accountId: row.account_id,
  requestId: row.request_id,
  digest: row.digest,
  sealedFor: row.sealed_for,
  certificateSha256: row.certificate_sha256,
  signature: row.signature,
  loggedAt: row.logged_at,
});

/** Rolls the transaction back and says the account had no credit for the seal. */
class NoCredits extends Error {}

/** The seal service's records in PostgreSQL: keys, verification, credits and the seal log. */
export function postgresSealStore(sql: postgres.Sql): SealStore {
  const findRequest = async (
    on: postgres.Sql | postgres.TransactionSql,
    accountId: string,
    requestId: string,
  ) => {
    const [row] = await on<LogRow[]>`
      select id, account_id, request_id::text as request_id, digest, sealed_for,
        certificate_sha256, signature, logged_at
      from app_seal_log where account_id = ${accountId} and request_id = ${requestId}`;
    return row ? toEntry(row) : null;
  };

  return {
    async findKey(keyHash, now) {
      const [row] = await sql<
        {
          id: string;
          key_hash: string;
          scopes: string[];
          account_id: string;
          last_used_at: Date | null;
        }[]
      >`
        select k.id, k.key_hash, k.scopes, w.account_id, k.last_used_at
        from app_api_keys k join app_workspaces w on w.id = k.workspace_id
        where k.key_hash = ${keyHash} and k.revoked_at is null`;
      if (!row) return null;
      if (
        !row.last_used_at ||
        now.getTime() - row.last_used_at.getTime() > LAST_USED_RESOLUTION_MS
      ) {
        await sql`update app_api_keys set last_used_at = ${now} where id = ${row.id}`;
      }
      return {
        id: row.id,
        accountId: row.account_id,
        scopes: row.scopes,
        keyHash: row.key_hash,
      };
    },

    async account(accountId) {
      const [row] = await sql<
        {
          plan: string;
          status: SealVerificationStatus | null;
          internal: boolean | null;
          organisation_name: string | null;
          credits: number | null;
        }[]
      >`
        select a.plan, s.status, s.internal, s.organisation_name, c.available as credits
        from app_accounts a
        left join app_seal_accounts s on s.account_id = a.id
        left join app_seal_credits c on c.account_id = a.id
        where a.id = ${accountId}`;
      return {
        status: row?.status ?? null,
        internal: row?.internal ?? false,
        organisationName: row?.organisation_name ?? null,
        plan: isPlan(row?.plan) ? row.plan : 'free',
        credits: row?.credits ?? 0,
      };
    },

    findRequest: (accountId, requestId) => findRequest(sql, accountId, requestId),

    async record(seal, now) {
      try {
        return await sql.begin(async (tx) => {
          const [row] = await tx<LogRow[]>`
            insert into app_seal_log (
              id, account_id, api_key_id, request_id, digest, sealed_for, certificate_sha256,
              signature, billed, logged_at
            ) values (
              ${seal.sealId}, ${seal.accountId}, ${seal.apiKeyId}, ${seal.requestId},
              ${seal.digest}, ${seal.sealedFor}, ${seal.certificateSha256}, ${seal.signature},
              ${seal.charge}, ${now}
            )
            on conflict (account_id, request_id) do nothing
            returning id, account_id, request_id::text as request_id, digest, sealed_for,
              certificate_sha256, signature, logged_at`;
          if (!row) {
            const entry = await findRequest(tx, seal.accountId, seal.requestId);
            if (!entry) throw new Error('seal log row vanished');
            return { outcome: 'exists' as const, entry };
          }
          if (
            seal.charge &&
            !(await consumeSealCredit(tx, { accountId: seal.accountId, ref: seal.sealId }))
          ) {
            throw new NoCredits();
          }
          return { outcome: 'recorded' as const, entry: toEntry(row) };
        });
      } catch (err) {
        if (err instanceof NoCredits) return { outcome: 'no_credits' };
        throw err;
      }
    },

    async findByDigest(digest) {
      const [row] = await sql<{ id: string; sealed_for: string; logged_at: Date }[]>`
        select id, sealed_for, logged_at from app_seal_log
        where digest = ${digest} order by logged_at, id limit 1`;
      return row
        ? { sealId: row.id, sealedFor: row.sealed_for, sealedAt: row.logged_at.toISOString() }
        : null;
    },
  };
}
