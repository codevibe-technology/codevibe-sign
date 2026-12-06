import 'server-only';
import type postgres from 'postgres';
import { DEFAULT_API_KEY_SCOPES, isApiKeyScope, type ApiKeyScope } from '@/lib/seal-service';
import { randomId, randomSecret, sha256Hex } from './crypto';
import { AppError } from './errors';
import { userLabel } from './profile';

export const API_KEY_PREFIX = 'cvs_';
const KEY_SHAPE = /^cvs_[A-Za-z0-9_-]{43}$/;
const LAST_USED_RESOLUTION_MS = 60_000;

export interface ApiKeyRecord {
  id: string;
  name: string;
  /** The first characters of the key, so people can tell keys apart. Not secret. */
  prefix: string;
  createdAt: Date;
  createdByName: string | null;
  lastUsedAt: Date | null;
  /** What the key may be used for; `envelopes` for a key made before scopes existed. */
  scopes: ApiKeyScope[];
}

/** The scopes asked for a new key: known ones, each once, and at least one. */
export function cleanScopes(scopes: readonly string[] | undefined): ApiKeyScope[] {
  if (scopes === undefined) return [...DEFAULT_API_KEY_SCOPES];
  const clean = [...new Set(scopes)];
  if (clean.length === 0 || !clean.every(isApiKeyScope)) {
    throw new AppError('VALIDATION', 'Choose what the key may be used for', 'scopes');
  }
  return clean;
}

export function cleanKeyName(name: string): string {
  const clean = name.replace(/\s+/g, ' ').trim();
  if (!clean) throw new AppError('VALIDATION', 'Name the key after what will use it', 'name');
  if (clean.length > 60)
    throw new AppError('VALIDATION', 'Keep the name under 60 characters', 'name');
  return clean;
}

/**
 * A key with the seal scope seals in the name of the account and spends its seal credits, so
 * only the owner of the account that holds the workspace may create one. A workspace admin
 * manages the workspace, not the account's name or money.
 *
 * Runs inside the transaction that inserts the key, and locks the workspace row first. A
 * transfer of the workspace holds that row for update while it moves the workspace and
 * revokes its seal keys, so a key is either created before the transfer and revoked by it, or
 * checked after it against the new owner. Without the lock a key made during the transfer
 * could land after the revocation and stay with the previous owner.
 */
async function assertMayCreateSealKey(
  tx: postgres.TransactionSql,
  workspaceId: string,
  userId: string,
) {
  // Two statements: the lock waits for a transfer to finish, and the owner is then read as
  // the transfer left it.
  await tx`select 1 from app_workspaces where id = ${workspaceId} for share`;
  const [row] = await tx<{ owner_user_id: string | null }[]>`
    select a.owner_user_id from app_workspaces w join app_accounts a on a.id = w.account_id
    where w.id = ${workspaceId}`;
  if (!row || row.owner_user_id !== userId) {
    throw new AppError(
      'FORBIDDEN',
      'Only the owner of the account can create a key with the Codevibe seal scope, because it seals in the name of the account and uses its seal credits. Ask the owner to create it, or create a key without that scope.',
      'scopes',
    );
  }
}

/** Creates a key and returns it in full. This is the only time the full key exists. */
export async function createApiKey(
  sql: postgres.Sql,
  input: { workspaceId: string; name: string; createdBy: string; scopes?: readonly string[] },
): Promise<{ id: string; key: string; prefix: string; scopes: ApiKeyScope[] }> {
  const name = cleanKeyName(input.name);
  const scopes = cleanScopes(input.scopes);
  const key = `${API_KEY_PREFIX}${randomSecret()}`;
  const id = randomId('key');
  const prefix = key.slice(0, 10);
  // The check and the insert are one transaction, under the lock the check takes.
  await sql.begin(async (tx) => {
    if (scopes.includes('seal')) {
      await assertMayCreateSealKey(tx, input.workspaceId, input.createdBy);
    }
    await tx`insert into app_api_keys (id, workspace_id, name, key_hash, prefix, created_by, scopes)
      values (
        ${id}, ${input.workspaceId}, ${name}, ${sha256Hex(key)}, ${prefix}, ${input.createdBy},
        ${scopes}
      )`;
  });
  return { id, key, prefix, scopes };
}

export async function listApiKeys(sql: postgres.Sql, workspaceId: string): Promise<ApiKeyRecord[]> {
  return sql<ApiKeyRecord[]>`
    select k.id, k.name, k.prefix, k.created_at as "createdAt", ${userLabel(sql)} as "createdByName",
      k.last_used_at as "lastUsedAt", k.scopes
    from app_api_keys k left join auth_users u on u.id = k.created_by
    where k.workspace_id = ${workspaceId} and k.revoked_at is null
    order by k.created_at desc`;
}

/**
 * Revokes every live key of a workspace that carries the seal scope, and says how many. For
 * the moment a workspace moves to another account: such a key would otherwise seal in the
 * new account's name and spend its credits, in the hands of whoever held it before. Keys
 * for envelopes only stay, like the workspace's documents and webhooks.
 */
export async function revokeSealKeys(
  sql: postgres.Sql | postgres.TransactionSql,
  workspaceId: string,
  now: Date,
): Promise<number> {
  const rows = await sql`update app_api_keys set revoked_at = ${now}
    where workspace_id = ${workspaceId} and revoked_at is null and 'seal' = any (scopes)
    returning id`;
  return rows.length;
}

export async function revokeApiKey(sql: postgres.Sql, workspaceId: string, keyId: string) {
  const rows = await sql`update app_api_keys set revoked_at = now()
    where id = ${keyId} and workspace_id = ${workspaceId} and revoked_at is null
    returning id`;
  if (rows.length === 0) throw new AppError('NOT_FOUND', 'That key was already revoked');
}

/**
 * The workspace a presented key acts in, or null for anything that is not a live key. Only
 * the hash is looked up; the lookup is by unique index, so it reveals nothing about other keys.
 */
export async function resolveApiKey(
  sql: postgres.Sql,
  presented: string,
  now = new Date(),
): Promise<{ id: string; workspaceId: string; scopes: string[] } | null> {
  if (!KEY_SHAPE.test(presented)) return null;
  const [row] = await sql<
    { id: string; workspace_id: string; last_used_at: Date | null; scopes: string[] }[]
  >`
    select id, workspace_id, last_used_at, scopes from app_api_keys
    where key_hash = ${sha256Hex(presented)} and revoked_at is null`;
  if (!row) return null;
  if (!row.last_used_at || now.getTime() - row.last_used_at.getTime() > LAST_USED_RESOLUTION_MS) {
    await sql`update app_api_keys set last_used_at = ${now} where id = ${row.id}`;
  }
  return { id: row.id, workspaceId: row.workspace_id, scopes: row.scopes };
}
