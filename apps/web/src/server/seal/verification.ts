import 'server-only';
import type postgres from 'postgres';
import type {
  SealVerificationDetails,
  SealVerificationStatus,
  TaxIdKind,
} from '@/lib/seal-service';
import { recordAudit } from '../billing/audit';
import { AppError } from '../errors';

type Sql = postgres.Sql | postgres.TransactionSql;

/** An account's request to use the seal service, and where it stands. */
export interface SealVerification extends SealVerificationDetails {
  status: SealVerificationStatus;
  internal: boolean;
  submittedAt: string;
  decidedAt: string | null;
  /** What the reviewer wrote, shown to the account owner. */
  decisionNote: string | null;
}

interface Row {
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
  decision_note: string | null;
}

const toVerification = (row: Row): SealVerification => ({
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
  decisionNote: row.decision_note,
});

export async function getSealVerification(
  sql: Sql,
  accountId: string,
): Promise<SealVerification | null> {
  const [row] = await sql<Row[]>`
    select status, internal, organisation_name, tax_id_kind, tax_id, contact_name,
      contact_email, contact_phone, submitted_at, decided_at, decision_note
    from app_seal_accounts where account_id = ${accountId}`;
  return row ? toVerification(row) : null;
}

/**
 * Sends an account's organisation details for review, or sends corrected ones again. The
 * request is `pending` until an operator decides. Details cannot be changed once approved or
 * while suspended: the approval was for those details, so a change goes through support.
 */
export async function submitSealVerification(
  sql: postgres.Sql,
  input: { accountId: string; userId: string; details: SealVerificationDetails },
): Promise<SealVerification> {
  const { details } = input;
  return sql.begin(async (tx) => {
    const [current] = await tx<{ status: SealVerificationStatus; internal: boolean }[]>`
      select status, internal from app_seal_accounts
      where account_id = ${input.accountId} for update`;
    if (current && (current.status === 'approved' || current.status === 'suspended')) {
      throw new AppError(
        'CONFLICT',
        current.status === 'approved'
          ? 'This account is already approved. To change the organisation details, write to hello@codevibe.in.'
          : 'Sealing is suspended for this account. Write to hello@codevibe.in to have it looked at.',
      );
    }
    const [row] = await tx<Row[]>`
      insert into app_seal_accounts (
        account_id, status, organisation_name, tax_id_kind, tax_id, contact_name,
        contact_email, contact_phone, submitted_by, submitted_at
      ) values (
        ${input.accountId}, 'pending', ${details.organisationName}, ${details.taxIdKind},
        ${details.taxId}, ${details.contactName}, ${details.contactEmail},
        ${details.contactPhone}, ${input.userId}, now()
      )
      on conflict (account_id) do update set
        status = 'pending',
        organisation_name = excluded.organisation_name,
        tax_id_kind = excluded.tax_id_kind,
        tax_id = excluded.tax_id,
        contact_name = excluded.contact_name,
        contact_email = excluded.contact_email,
        contact_phone = excluded.contact_phone,
        submitted_by = excluded.submitted_by,
        submitted_at = now(),
        decided_at = null,
        decided_by = null,
        decision_note = null,
        updated_at = now()
      returning status, internal, organisation_name, tax_id_kind, tax_id, contact_name,
        contact_email, contact_phone, submitted_at, decided_at, decision_note`;
    await recordAudit(tx, {
      accountId: input.accountId,
      actorId: input.userId,
      action: current ? 'seal.verification_resubmitted' : 'seal.verification_submitted',
      data: { organisation: details.organisationName, taxIdKind: details.taxIdKind },
    });
    return toVerification(row!);
  });
}

export interface SealUsage {
  /** Seals made for the account, ever. */
  total: number;
  /** Seals made in the last 30 days. */
  last30Days: number;
  lastSealAt: string | null;
}

export async function sealUsage(sql: Sql, accountId: string): Promise<SealUsage> {
  const [row] = await sql<{ total: number; recent: number; last_at: Date | null }[]>`
    select count(*)::int as total,
      count(*) filter (where logged_at > now() - interval '30 days')::int as recent,
      max(logged_at) as last_at
    from app_seal_log where account_id = ${accountId}`;
  return {
    total: row?.total ?? 0,
    last30Days: row?.recent ?? 0,
    lastSealAt: row?.last_at?.toISOString() ?? null,
  };
}
