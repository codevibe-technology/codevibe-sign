'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { sealVerificationShape, taxIdProblem } from '@/lib/seal-service';
import { enforceBillingLimit } from '../billing/limits';
import type { CheckoutSession } from '../billing/orders';
import { billingDeps } from '../billing/runtime';
import { clientAddress } from '../client-address';
import { db } from '../db';
import { AppError } from '../errors';
import { workspacePlan } from '../plans';
import { createSealCreditsOrder } from '../seal/orders';
import { sealServiceEnabled } from '../seal/runtime';
import { submitSealVerification, type SealVerification } from '../seal/verification';
import { accountAction, type AccountContext } from './action';

/**
 * An action on the account's use of the seal service. The service runs on the hosted cloud
 * only, and only once it is switched on: anywhere else these answer as if they were not
 * there. Verification and credits belong to the account, so its owner or a billing admin acts.
 */
function sealAction<S extends z.ZodObject, T>(
  schema: S,
  handler: (ctx: AccountContext, input: z.infer<S>) => Promise<T>,
) {
  return accountAction('billing.manage', schema, async (ctx, input) => {
    if (!sealServiceEnabled()) throw new AppError('NOT_FOUND', 'Not found');
    return handler(ctx, input);
  });
}

const refresh = (slug: string) => revalidatePath(`/dashboard/${slug}/settings`, 'layout');

/** Sends the organisation's details for review, or sends corrected ones again. */
export const submitSealVerificationAction = sealAction(
  z.object(sealVerificationShape).superRefine((details, ctx) => {
    const problem = taxIdProblem(details.taxIdKind, details.taxId);
    if (problem) ctx.addIssue({ code: 'custom', path: ['taxId'], message: problem });
  }),
  async (ctx, details): Promise<SealVerification> => {
    await enforceBillingLimit('orders', `seal-verify:${ctx.accountId}:${ctx.user.id}`);
    const saved = await submitSealVerification(db(), {
      accountId: ctx.accountId,
      userId: ctx.user.id,
      details,
    });
    refresh(ctx.workspace.slug);
    return saved;
  },
);

/** Opens an order for a pack of seal credits and returns what Razorpay Checkout needs. */
export const createSealCreditsOrderAction = sealAction(
  z.object({ credits: z.coerce.number().int().min(1).max(100_000) }),
  async (ctx, input): Promise<CheckoutSession> => {
    await enforceBillingLimit('orders', `${ctx.accountId}:${ctx.user.id}`);
    const sql = db();
    const { plan } = await workspacePlan(sql, ctx.workspace.id);
    const { checkout } = await createSealCreditsOrder(sql, billingDeps(), {
      accountId: ctx.accountId,
      userId: ctx.user.id,
      plan,
      credits: input.credits,
      ip: clientAddress(await headers()),
    });
    return checkout;
  },
);
