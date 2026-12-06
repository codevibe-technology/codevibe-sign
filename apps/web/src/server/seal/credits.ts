import 'server-only';
import type postgres from 'postgres';
import { randomId } from '../crypto';

type Sql = postgres.Sql | postgres.TransactionSql;
type Tx = postgres.TransactionSql;

/**
 * Seal credits: one credit pays for one seal made through the seal service. The same shape as
 * the Aadhaar eSign credits (a balance row per account and a ledger that is unique per
 * account, kind and reference), kept apart from them so neither can be spent as the other.
 * A seal is made and paid for in one step, so there is nothing to hold in between.
 */
export type SealCreditKind = 'grant' | 'consume' | 'void';

export interface SealCreditEntry {
  id: string;
  kind: SealCreditKind;
  credits: number;
  /** An order id for a grant, a seal id for a use. */
  ref: string;
  reason: string | null;
  createdAt: string;
}

function atomic<T>(sql: Sql, work: (tx: Tx) => Promise<T>): Promise<T> {
  const run = 'savepoint' in sql ? sql.savepoint(work) : sql.begin(work);
  return run as Promise<T>;
}

async function lockBalance(tx: Tx, accountId: string): Promise<number> {
  await tx`
    insert into app_seal_credits (account_id) values (${accountId})
    on conflict (account_id) do nothing`;
  const [row] = await tx<{ available: number }[]>`
    select available from app_seal_credits where account_id = ${accountId} for update`;
  return row!.available;
}

async function record(
  tx: Tx,
  entry: {
    accountId: string;
    kind: SealCreditKind;
    credits: number;
    ref: string;
    reason?: string | null;
    mode?: 'test' | 'live' | null;
  },
): Promise<boolean> {
  const rows = await tx`
    insert into app_seal_credit_ledger (id, account_id, kind, credits, ref, reason, mode)
    values (
      ${randomId('scl')}, ${entry.accountId}, ${entry.kind}, ${entry.credits}, ${entry.ref},
      ${entry.reason ?? null}, ${entry.mode ?? null}
    )
    on conflict (account_id, kind, ref) do nothing
    returning id`;
  return rows.length === 1;
}

export async function sealCreditBalance(sql: Sql, accountId: string): Promise<number> {
  const [row] = await sql<{ available: number }[]>`
    select available from app_seal_credits where account_id = ${accountId}`;
  return row?.available ?? 0;
}

/**
 * Adds credits to an account, once per `ref` (an order, or an operator's note). Returns false
 * when that grant was already made, so a repeated fulfilment adds nothing.
 */
export async function grantSealCredits(
  sql: Sql,
  input: {
    accountId: string;
    credits: number;
    ref: string;
    reason?: string;
    mode?: 'test' | 'live';
  },
): Promise<boolean> {
  if (!Number.isInteger(input.credits) || input.credits < 1) {
    throw new Error('credits must be a whole number above zero');
  }
  return atomic(sql, async (tx) => {
    await lockBalance(tx, input.accountId);
    if (!(await record(tx, { ...input, kind: 'grant' }))) return false;
    await tx`
      update app_seal_credits
      set available = available + ${input.credits}, updated_at = now()
      where account_id = ${input.accountId}`;
    return true;
  });
}

/**
 * Takes one credit for the seal `ref`, inside the transaction that logs the seal. False, and
 * nothing changes, when the account has none: the balance never goes below zero.
 */
export async function consumeSealCredit(
  tx: Tx,
  input: { accountId: string; ref: string },
): Promise<boolean> {
  if ((await lockBalance(tx, input.accountId)) < 1) return false;
  if (!(await record(tx, { ...input, kind: 'consume', credits: 1 }))) return true;
  await tx`
    update app_seal_credits set available = available - 1, updated_at = now()
    where account_id = ${input.accountId}`;
  return true;
}

/**
 * Removes up to `upTo` unused credits and writes one `void` line for what was removed, once
 * per `ref`. Used credits stay used. Returns how many were removed.
 */
export async function voidSealCredits(
  tx: Tx,
  input: { accountId: string; upTo: number; ref: string; reason: string },
): Promise<number> {
  const take = Math.min(await lockBalance(tx, input.accountId), Math.max(0, input.upTo));
  if (take < 1) return 0;
  if (!(await record(tx, { ...input, kind: 'void', credits: take }))) return 0;
  await tx`
    update app_seal_credits set available = available - ${take}, updated_at = now()
    where account_id = ${input.accountId}`;
  return take;
}

/** The newest ledger lines of an account. */
export async function sealCreditHistory(
  sql: Sql,
  accountId: string,
  limit = 100,
): Promise<SealCreditEntry[]> {
  const rows = await sql<
    {
      id: string;
      kind: SealCreditKind;
      credits: number;
      ref: string;
      reason: string | null;
      created_at: Date;
    }[]
  >`
    select id, kind, credits, ref, reason, created_at
    from app_seal_credit_ledger
    where account_id = ${accountId}
    order by created_at desc, id desc
    limit ${Math.min(Math.max(limit, 1), 500)}`;
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    credits: row.credits,
    ref: row.ref,
    reason: row.reason,
    createdAt: row.created_at.toISOString(),
  }));
}
