import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ManagedBy } from '@/components/billing/managed-by';
import { SealServicePanel } from '@/components/settings/seal-service-panel';
import { formatInr } from '@/lib/billing/money';
import { canManageBilling } from '@/lib/roles';
import { accountOfWorkspace, accountOwnerName } from '@/server/accounts';
import { requireWorkspace } from '@/server/auth/guards';
import { billingConfig, sealCreditsOffer } from '@/server/billing/config';
import { getBillingDetails } from '@/server/billing/details';
import { db } from '@/server/db';
import { env } from '@/server/env';
import { sealCreditBalance, sealCreditHistory } from '@/server/seal/credits';
import { sealServiceEnabled } from '@/server/seal/runtime';
import { getSealVerification, sealUsage } from '@/server/seal/verification';

export const metadata: Metadata = { title: 'Seal service' };

export default async function SealSettings({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { workspace, user, role } = await requireWorkspace(slug, 'billing.manage');
  if (!sealServiceEnabled()) notFound();
  const sql = db();
  const account = await accountOfWorkspace(sql, workspace.id);
  // Verification and seal credits belong to the account: its owner and billing admins see
  // them, nobody else.
  if (!canManageBilling(role, account.ownerUserId === user.id)) {
    return (
      <ManagedBy
        owner={await accountOwnerName(sql, workspace.id)}
        what="the business verification and seal credits are kept once"
        hidden
      />
    );
  }
  const offer = sealCreditsOffer(billingConfig(), account.plan);
  const [verification, credits, history, usage, details] = await Promise.all([
    getSealVerification(sql, account.id),
    sealCreditBalance(sql, account.id),
    sealCreditHistory(sql, account.id, 20),
    sealUsage(sql, account.id),
    getBillingDetails(sql, account.id),
  ]);
  return (
    <SealServicePanel
      workspaceId={workspace.id}
      slug={slug}
      serviceUrl={`${env().APP_URL}/api`}
      verification={verification}
      credits={credits}
      history={history}
      usage={usage}
      hasBillingDetails={details !== null}
      offer={{
        unavailable: offer.unavailable,
        // Finished text only: how a price is made up never reaches the browser.
        price: offer.pricePaise === null ? null : formatInr(offer.pricePaise),
        packs: offer.packs.map((size) => ({
          credits: size,
          price: offer.pricePaise === null ? null : formatInr(offer.pricePaise * size),
        })),
        gstPercent: offer.gstPercent,
        testMode: offer.testMode,
        included: offer.included,
      }}
    />
  );
}
