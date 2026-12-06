import 'server-only';
import type postgres from 'postgres';
import {
  nameProblem,
  normalName,
  SEAL_VERIFICATION_STATUSES,
  type SealVerificationStatus,
  type TaxIdKind,
} from '@/lib/seal-service';
import { recordAudit } from '../billing/audit';
import { randomId } from '../crypto';
import { grantSealCredits } from './credits';

/**
 * What the operator does to the seal service: review business verifications, suspend an
 * account, mark Codevibe's own accounts internal, grant credits and read usage. Called by the
 * `seal:admin` script and by the admin API; nothing a customer can reach calls it.
 */

/** Refusals of this module, each a sentence the operator can act on. */
export class SealAdminError extends Error {
  constructor(
    readonly code: 'not_found' | 'invalid' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'SealAdminError';
  }
}

export interface SealAccountRow {
  accountId: string;
  /** The account owner's email address; null for an account nobody owns. */
  owner: string | null;
  plan: string;
  status: SealVerificationStatus;
  internal: boolean;
  organisationName: string;
  taxIdKind: TaxIdKind;
  taxId: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string | null;
  submittedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  credits: number;
  seals: number;
  seals30Days: number;
  lastSealAt: string | null;
}

interface Row {
  account_id: string;
  owner: string | null;
  plan: string;
  status: SealVerificationStatus;
  internal: boolean;
  organisation_name: string;
  tax_id_kind: TaxIdKind;
  tax_id: string;
  contact_name: string;
  contact_email: string;
  contact_phone: string | null;
  submitted_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  decision_note: string | null;
  credits: number;
  seals: number;
  seals_30: number;
  last_seal_at: Date | null;
}

const toRow = (row: Row): SealAccountRow => ({
  accountId: row.account_id,
  owner: row.owner,
  plan: row.plan,
  status: row.status,
  internal: row.internal,
  organisationName: row.organisation_name,
  taxIdKind: row.tax_id_kind,
  taxId: row.tax_id,
  contactName: row.contact_name,
  contactEmail: row.contact_email,
  contactPhone: row.contact_phone,
  submittedAt: row.submitted_at.toISOString(),
  decidedAt: row.decided_at?.toISOString() ?? null,
  decidedBy: row.decided_by,
  decisionNote: row.decision_note,
  credits: row.credits,
  seals: row.seals,
  seals30Days: row.seals_30,
  lastSealAt: row.last_seal_at?.toISOString() ?? null,
});

const isStatus = (value: unknown): value is SealVerificationStatus =>
  typeof value === 'string' && (SEAL_VERIFICATION_STATUSES as readonly string[]).includes(value);

/**
 * Accounts that asked for the seal service, with their usage: the verification queue when
 * `status` is `pending`, oldest first; otherwise the newest decision first.
 */
export async function listSealAccounts(
  sql: postgres.Sql,
  filter: { status?: string | null; limit?: number } = {},
): Promise<SealAccountRow[]> {
  if (filter.status != null && !isStatus(filter.status)) {
    throw new SealAdminError(
      'invalid',
      `status must be one of ${SEAL_VERIFICATION_STATUSES.join(', ')}`,
    );
  }
  const status = filter.status ?? null;
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  const rows = await sql<Row[]>`
    select s.account_id, u.email as owner, a.plan, s.status, s.internal, s.organisation_name,
      s.tax_id_kind, s.tax_id, s.contact_name, s.contact_email, s.contact_phone,
      s.submitted_at, s.decided_at, s.decided_by, s.decision_note,
      coalesce(c.available, 0)::int as credits,
      coalesce(l.seals, 0)::int as seals,
      coalesce(l.seals_30, 0)::int as seals_30,
      l.last_seal_at
    from app_seal_accounts s
    join app_accounts a on a.id = s.account_id
    left join auth_users u on u.id = a.owner_user_id
    left join app_seal_credits c on c.account_id = s.account_id
    left join lateral (
      select count(*) as seals,
        count(*) filter (where logged_at > now() - interval '30 days') as seals_30,
        max(logged_at) as last_seal_at
      from app_seal_log where account_id = s.account_id
    ) l on true
    where ${status === null ? sql`true` : sql`s.status = ${status}`}
    order by
      case when s.status = 'pending' then s.submitted_at end asc,
      coalesce(s.decided_at, s.submitted_at) desc
    limit ${limit}`;
  return rows.map(toRow);
}

/**
 * The account an operator names: its id (`acct_...`), the slug of one of its workspaces, or
 * its owner's email address.
 */
export async function findSealTarget(
  sql: postgres.Sql | postgres.TransactionSql,
  target: string,
): Promise<string> {
  const name = target.trim();
  if (name === '' || name.length > 254) {
    throw new SealAdminError('invalid', 'Name an account id, a workspace slug or an owner email.');
  }
  const [found] = name.includes('@')
    ? await sql<{ id: string }[]>`
        select a.id from app_accounts a join auth_users u on u.id = a.owner_user_id
        where lower(u.email) = ${name.toLowerCase()}`
    : name.startsWith('acct_')
      ? await sql<{ id: string }[]>`select id from app_accounts where id = ${name}`
      : await sql<{ id: string }[]>`
          select account_id as id from app_workspaces where slug = ${name}`;
  if (!found) {
    throw new SealAdminError(
      'not_found',
      `No account matches "${name}". Use an account id, a workspace slug or the owner's email.`,
    );
  }
  return found.id;
}

export type SealDecision = 'approve' | 'reject' | 'suspend' | 'reinstate';

/** What each decision moves a verification to, and from which states it may be made. */
const DECISIONS: Record<
  SealDecision,
  { to: SealVerificationStatus; from: readonly SealVerificationStatus[] }
> = {
  approve: { to: 'approved', from: ['pending', 'rejected'] },
  reject: { to: 'rejected', from: ['pending'] },
  suspend: { to: 'suspended', from: ['approved', 'pending'] },
  reinstate: { to: 'approved', from: ['suspended'] },
};

export const isSealDecision = (value: unknown): value is SealDecision =>
  typeof value === 'string' && value in DECISIONS;

const cleanNote = (note: string | null | undefined): string | null => {
  const clean = (note ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length > 500)
    throw new SealAdminError('invalid', 'Keep the note under 500 characters.');
  return clean === '' ? null : clean;
};

const cleanActor = (by: string): string => {
  const clean = by.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (clean === '') throw new SealAdminError('invalid', 'Say who is deciding (decidedBy).');
  return clean;
};

/**
 * Approves, rejects, suspends or reinstates an account's verification, and writes who did it
 * to the audit log, in one transaction. Rejecting and suspending need a note: the account
 * owner reads it.
 */
export async function decideSealVerification(
  sql: postgres.Sql,
  input: { target: string; decision: SealDecision; decidedBy: string; note?: string | null },
): Promise<{ accountId: string; from: SealVerificationStatus; to: SealVerificationStatus }> {
  const rule = DECISIONS[input.decision];
  const note = cleanNote(input.note);
  const decidedBy = cleanActor(input.decidedBy);
  if ((input.decision === 'reject' || input.decision === 'suspend') && !note) {
    throw new SealAdminError(
      'invalid',
      `Give a note when you ${input.decision}: the account owner reads it.`,
    );
  }
  return sql.begin(async (tx) => {
    const accountId = await findSealTarget(tx, input.target);
    const [current] = await tx<{ status: SealVerificationStatus; internal: boolean }[]>`
      select status, internal from app_seal_accounts where account_id = ${accountId} for update`;
    if (!current) {
      throw new SealAdminError(
        'not_found',
        'This account has not sent a business verification. There is nothing to decide.',
      );
    }
    if (current.internal) {
      throw new SealAdminError(
        'conflict',
        'This is an internal account. Take the internal flag off first (internal off).',
      );
    }
    if (!rule.from.includes(current.status)) {
      throw new SealAdminError(
        'conflict',
        `A verification that is ${current.status} cannot be moved with "${input.decision}".`,
      );
    }
    await tx`
      update app_seal_accounts
      set status = ${rule.to}, decided_at = now(), decided_by = ${decidedBy},
        decision_note = ${note}, updated_at = now()
      where account_id = ${accountId}`;
    await recordAudit(tx, {
      accountId,
      action: `seal.verification_${rule.to}`,
      data: { from: current.status, by: decidedBy, note },
    });
    return { accountId, from: current.status, to: rule.to };
  });
}

/**
 * Marks an account internal (verified, unlimited, never billed: Codevibe's own products) or
 * takes the mark off again. An account without a verification gets one in `name`.
 */
export async function setSealInternal(
  sql: postgres.Sql,
  input: { target: string; internal: boolean; decidedBy: string; name?: string | null },
): Promise<{ accountId: string; internal: boolean }> {
  const decidedBy = cleanActor(input.decidedBy);
  const name = normalName(input.name ?? '');
  if (name.length > 160) throw new SealAdminError('invalid', 'Keep the name under 160 characters.');
  const problem = (input.name ?? '').includes('\uFEFF')
    ? 'The name holds an invisible character, U+FEFF. Remove it and type the name as plain text.'
    : nameProblem(name);
  if (problem) throw new SealAdminError('invalid', problem);
  return sql.begin(async (tx) => {
    const accountId = await findSealTarget(tx, input.target);
    const [current] = await tx<{ internal: boolean }[]>`
      select internal from app_seal_accounts where account_id = ${accountId} for update`;
    if (!current) {
      if (!input.internal) {
        throw new SealAdminError('not_found', 'This account has no seal verification.');
      }
      if (name.length < 2) {
        throw new SealAdminError(
          'invalid',
          'Give the name documents are sealed for when none is sent, for example "Hrvibe".',
        );
      }
      const [owner] = await tx<{ email: string | null }[]>`
        select u.email from app_accounts a left join auth_users u on u.id = a.owner_user_id
        where a.id = ${accountId}`;
      await tx`
        insert into app_seal_accounts (
          account_id, status, internal, organisation_name, tax_id_kind, tax_id, contact_name,
          contact_email, decided_at, decided_by, decision_note
        ) values (
          ${accountId}, 'approved', true, ${name}, 'pan', 'INTERNAL', ${decidedBy},
          ${owner?.email ?? 'hello@codevibe.in'}, now(), ${decidedBy}, 'Internal account'
        )`;
    } else {
      // Off leaves the account as an ordinary one waiting for review, never approved by default.
      await tx`
        update app_seal_accounts
        set internal = ${input.internal},
          status = ${input.internal ? 'approved' : 'pending'},
          organisation_name = ${name.length >= 2 ? name : tx`organisation_name`},
          decided_at = now(), decided_by = ${decidedBy},
          decision_note = ${input.internal ? 'Internal account' : 'Internal flag removed'},
          updated_at = now()
        where account_id = ${accountId}`;
    }
    await recordAudit(tx, {
      accountId,
      action: input.internal ? 'seal.internal_set' : 'seal.internal_removed',
      data: { by: decidedBy },
    });
    return { accountId, internal: input.internal };
  });
}

/** Adds seal credits by hand, for example after a bank transfer. Recorded with who and why. */
export async function grantSealCreditsByOperator(
  sql: postgres.Sql,
  input: { target: string; credits: number; decidedBy: string; note?: string | null },
): Promise<{ accountId: string; credits: number }> {
  const decidedBy = cleanActor(input.decidedBy);
  const note = cleanNote(input.note);
  if (!Number.isInteger(input.credits) || input.credits < 1 || input.credits > 1_000_000) {
    throw new SealAdminError('invalid', 'credits must be a whole number from 1 to 1,000,000.');
  }
  return sql.begin(async (tx) => {
    const accountId = await findSealTarget(tx, input.target);
    await grantSealCredits(tx, {
      accountId,
      credits: input.credits,
      ref: randomId('grant'),
      reason: `operator: ${note ?? 'no note'}`.slice(0, 200),
    });
    await recordAudit(tx, {
      accountId,
      action: 'seal.credits_granted_by_operator',
      data: { credits: input.credits, by: decidedBy, note },
    });
    return { accountId, credits: input.credits };
  });
}

export interface SealDay {
  /** `YYYY-MM-DD`, UTC. */
  day: string;
  seals: number;
  billed: number;
}

/** Seals per day for one account, newest first. No digests, no names of who was sealed for. */
export async function sealUsageByDay(
  sql: postgres.Sql,
  input: { target: string; days?: number },
): Promise<{ accountId: string; days: SealDay[] }> {
  const accountId = await findSealTarget(sql, input.target);
  const days = Math.min(Math.max(input.days ?? 30, 1), 366);
  const rows = await sql<SealDay[]>`
    select to_char(date_trunc('day', logged_at at time zone 'UTC'), 'YYYY-MM-DD') as day,
      count(*)::int as seals,
      count(*) filter (where billed)::int as billed
    from app_seal_log
    where account_id = ${accountId} and logged_at > now() - make_interval(days => ${days})
    group by 1 order by 1 desc`;
  return { accountId, days: [...rows] };
}
