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
  document_digest: string | null;
  sealed_for: string;
  named_customer: string | null;
  certificate_sha256: string;
  signed_attributes: string | null;
  signature: string;
  logged_at: Date;
}

const toEntry = (row: LogRow): SealLogEntry => ({
  sealId: row.id,
  accountId: row.account_id,
  requestId: row.request_id,
  digest: row.document_digest,
  sealedFor: row.sealed_for,
  namedCustomer: row.named_customer,
  certificateSha256: row.certificate_sha256,
  signedAttributes: row.signed_attributes,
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
      select id, account_id, request_id::text as request_id, document_digest, sealed_for,
        named_customer, certificate_sha256, signed_attributes, signature, logged_at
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
              id, account_id, api_key_id, request_id, document_digest, digest,
              signed_attributes, sealed_for, named_customer, certificate_sha256, signature,
              billed, logged_at
            ) values (
              ${seal.sealId}, ${seal.accountId}, ${seal.apiKeyId}, ${seal.requestId},
              ${seal.digest}, ${seal.signedDigest}, ${seal.signedAttributes}, ${seal.sealedFor},
              ${seal.namedCustomer}, ${seal.certificateSha256}, ${seal.signature},
              ${seal.charge}, ${now}
            )
            on conflict do nothing
            returning id, account_id, request_id::text as request_id, document_digest,
              sealed_for, named_customer, certificate_sha256, signed_attributes, signature,
              logged_at`;
          if (!row) {
            const entry = await findRequest(tx, seal.accountId, seal.requestId);
            // Not this request: the very same attributes are in the log already, from a seal
            // over the same digest in the same second. Nothing is written; a later try gets
            // attributes of its own.
            if (!entry) return { outcome: 'busy' as const };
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

    async findBySignedDigest(signedDigest) {
      const [row] = await sql<
        { id: string; sealed_for: string; logged_at: Date; verified_name: string | null }[]
      >`
        select l.id, l.sealed_for, l.logged_at,
          case when a.status = 'approved' then a.organisation_name end as verified_name
        from app_seal_log l left join app_seal_accounts a on a.account_id = l.account_id
        where l.digest = ${signedDigest} and l.signed_attributes is not null`;
      return row
        ? {
            sealId: row.id,
            sealedFor: row.sealed_for,
            sealedAt: row.logged_at.toISOString(),
            verifiedName: row.verified_name,
          }
        : null;
    },
  };
}
