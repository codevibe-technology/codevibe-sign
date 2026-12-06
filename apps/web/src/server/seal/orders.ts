import 'server-only';
import type postgres from 'postgres';
import { formatInr } from '@/lib/billing/money';
import type { Plan } from '@/lib/plans';
import { recordAudit } from '../billing/audit';
import { SEAL_CREDITS_UNAVAILABLE_MESSAGES, sealCreditsOffer } from '../billing/config';
import { BILLING_DETAILS_FIELD } from '../billing/credit-orders';
import { getBillingDetails } from '../billing/details';
import {
  createOrder,
  type BillingDeps,
  type BillingOrder,
  type CheckoutSession,
  type Fulfilment,
  type Reversal,
} from '../billing/orders';
import { AppError } from '../errors';
import { grantSealCredits, voidSealCredits } from './credits';

/** `Codevibe seal credits × 500 @ ₹10`: the one line of a seal credits invoice. */
export const sealCreditsLine = (credits: number, pricePaise: number) =>
  `Codevibe seal credits × ${credits} @ ${formatInr(pricePaise)}`;

/**
 * Opens an order for one pack of seal credits at the current price, through the same order
 * engine that sells Aadhaar eSign credits: the amount is computed here, the invoice carries
 * GST, and paying it adds the credits once. Whether the account is verified is not asked
 * here; credits can be bought while a verification is waiting.
 */
export async function createSealCreditsOrder(
  sql: postgres.Sql,
  deps: BillingDeps,
  input: { accountId: string; userId: string; plan: Plan; credits: number; ip?: string | null },
): Promise<{ order: BillingOrder; checkout: CheckoutSession }> {
  const offer = sealCreditsOffer(deps.config, input.plan);
  if (offer.unavailable || offer.pricePaise === null) {
    throw new AppError(
      'CONFLICT',
      SEAL_CREDITS_UNAVAILABLE_MESSAGES[offer.unavailable ?? 'price_not_set'],
    );
  }
  if (!offer.packs.includes(input.credits)) {
    throw new AppError('VALIDATION', 'Pick one of the seal credit packs on offer', 'credits');
  }
  const buyer = await getBillingDetails(sql, input.accountId);
  if (!buyer) {
    throw new AppError(
      'VALIDATION',
      'Add your billing details first. They are printed on the tax invoice.',
      BILLING_DETAILS_FIELD,
    );
  }
  return createOrder(sql, deps, {
    accountId: input.accountId,
    kind: 'seal_credits',
    lines: [
      {
        description: sealCreditsLine(input.credits, offer.pricePaise),
        quantity: input.credits,
        unitPaise: offer.pricePaise,
      },
    ],
    payload: { credits: input.credits },
    buyer,
    createdBy: input.userId,
    summary: `${input.credits} Codevibe seal credits`,
    ip: input.ip ?? null,
  });
}

/** Paying for a seal credits order adds its credits to the account, once. */
export const fulfilSealCredits: Fulfilment = async (tx, order) => {
  const credits = order.payload.credits;
  if (!order.accountId || typeof credits !== 'number') {
    throw new Error(`Seal credits order ${order.id} has no account or no credit count`);
  }
  const granted = await grantSealCredits(tx, {
    accountId: order.accountId,
    credits,
    ref: order.id,
    reason: 'purchase',
    // Credits bought with test payments are told apart, so they can be removed on going live.
    mode: order.mode,
  });
  if (granted) {
    await recordAudit(tx, {
      accountId: order.accountId,
      actorId: order.createdBy,
      action: 'seal.credits_granted',
      target: order.id,
      data: { credits },
    });
  }
};

/** A refunded seal credits order loses the credits it added, as far as they are not used. */
export const reverseSealCredits: Reversal = async (tx, order) => {
  const credits = order.payload.credits;
  if (!order.accountId || typeof credits !== 'number') return;
  const taken = await voidSealCredits(tx, {
    accountId: order.accountId,
    upTo: credits,
    ref: `refund:${order.id}`,
    reason: 'refund',
  });
  return { creditsTakenBack: taken, creditsAlreadyUsed: credits - taken };
};

/**
 * On a live install, removes seal credits that were bought with test payments and are still
 * unused. Use is counted against test credits first, so a credit paid for with real money is
 * never removed. Run from the background tick; a second run finds nothing left to do.
 */
export async function voidTestSealCredits(sql: postgres.Sql, now: Date): Promise<number> {
  const rows = await sql<{ account_id: string }[]>`
    select distinct l.account_id
    from app_seal_credit_ledger l
    join app_seal_credits c on c.account_id = l.account_id
    where l.kind = 'grant' and l.mode = 'test' and c.available > 0
    limit 200`;
  let removed = 0;
  for (const { account_id: accountId } of rows) {
    removed += await sql.begin(async (tx) => {
      await tx`select 1 from app_seal_credits where account_id = ${accountId} for update`;
      const [sums] = await tx<{ test: number; used: number; voided: number }[]>`
        select
          coalesce(sum(credits) filter (where kind = 'grant' and mode = 'test'), 0)::int as test,
          coalesce(sum(credits) filter (where kind = 'consume'), 0)::int as used,
          coalesce(sum(credits) filter (where kind = 'void' and reason = 'test'), 0)::int as voided
        from app_seal_credit_ledger where account_id = ${accountId}`;
      const left = (sums?.test ?? 0) - (sums?.used ?? 0) - (sums?.voided ?? 0);
      const taken = await voidSealCredits(tx, {
        accountId,
        upTo: left,
        ref: `test:${now.toISOString()}`,
        reason: 'test',
      });
      if (taken > 0) {
        await recordAudit(tx, {
          accountId,
          action: 'seal.credits_test_removed',
          data: { credits: taken },
        });
      }
      return taken;
    });
  }
  return removed;
}
