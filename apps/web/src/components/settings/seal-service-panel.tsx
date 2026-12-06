'use client';

import { BadgeCheck, Stamp } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition, type FormEvent } from 'react';
import { toast } from 'sonner';
import { openCheckout } from '@/components/billing/razorpay-checkout';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Field, Input, NativeSelect } from '@/components/ui/field';
import { LocalTime } from '@/components/ui/local-time';
import { SEAL_STATUS_TEXT, maskTaxId, type SealVerificationStatus } from '@/lib/seal-service';
import { confirmPaymentAction } from '@/server/actions/billing';
import { createSealCreditsOrderAction, submitSealVerificationAction } from '@/server/actions/seal';
import type { SealCreditEntry } from '@/server/seal/credits';
import type { SealUsage, SealVerification } from '@/server/seal/verification';
import { useAction } from './use-action';

export interface SealOfferView {
  unavailable: 'payments_not_configured' | 'price_not_set' | null;
  /** The price of one seal before tax, as text; null while none is published. */
  price: string | null;
  packs: { credits: number; price: string | null }[];
  gstPercent: number;
  testMode: boolean;
  /** The account's plan seals without credits. */
  included: boolean;
}

const TONES: Record<SealVerificationStatus, 'warning' | 'success' | 'danger'> = {
  pending: 'warning',
  approved: 'success',
  rejected: 'danger',
  suspended: 'danger',
};

const UNAVAILABLE: Record<NonNullable<SealOfferView['unavailable']>, string> = {
  payments_not_configured:
    'Seal credits are not on sale on this server yet. Write to hello@codevibe.in to use the Codevibe seal.',
  price_not_set:
    'Seal credits are not on sale on this server yet. Write to hello@codevibe.in to use the Codevibe seal.',
};

const ENTRY_LABELS: Record<SealCreditEntry['kind'], string> = {
  grant: 'Added',
  consume: 'Used for a seal',
  void: 'Removed',
};

/**
 * Settings, Seal service: the account's business verification, its seal credits and how to
 * set a self-hosted server up to seal with the Codevibe seal.
 */
export function SealServicePanel({
  workspaceId,
  slug,
  serviceUrl,
  verification,
  credits,
  history,
  usage,
  hasBillingDetails,
  offer,
}: {
  workspaceId: string;
  slug: string;
  serviceUrl: string;
  verification: SealVerification | null;
  credits: number;
  history: SealCreditEntry[];
  usage: SealUsage;
  hasBillingDetails: boolean;
  offer: SealOfferView;
}) {
  const router = useRouter();
  const submit = useAction();
  const [editing, setEditing] = useState(verification === null);
  const [pack, setPack] = useState(offer.packs[0]?.credits ?? 0);
  const [message, setMessage] = useState<string | null>(null);
  const [buying, startBuying] = useTransition();

  const status = verification?.status ?? null;
  const canEdit = status === null || status === 'pending' || status === 'rejected';
  const internal = verification?.internal ?? false;

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    form.set('workspaceId', workspaceId);
    submit.run(() => submitSealVerificationAction(form), {
      success: 'Sent for review',
      onSuccess: () => {
        setEditing(false);
        router.refresh();
      },
    });
  }

  function buy() {
    startBuying(async () => {
      setMessage(null);
      const order = await createSealCreditsOrderAction({ workspaceId, credits: pack });
      if (!order.ok) {
        setMessage(order.error);
        return;
      }
      let payment;
      try {
        payment = await openCheckout(order.data);
      } catch (error) {
        setMessage(error instanceof Error ? error.message : 'The payment window did not open.');
        return;
      }
      if (!payment) return;
      const confirmed = await confirmPaymentAction({ workspaceId, ...payment });
      if (!confirmed.ok) {
        setMessage(confirmed.error);
        return;
      }
      if (confirmed.data.status === 'paid') {
        toast.success(`${pack} seal credits added`);
        router.refresh();
      } else if (confirmed.data.status === 'pending') {
        setMessage(
          'The payment is still being confirmed. The credits appear here as soon as it is.',
        );
      } else {
        setMessage(
          'The payment did not go through and nothing was charged. If money left your account, it is returned by your bank within a few days.',
        );
      }
    });
  }

  return (
    <>
      <Card>
        <CardHeader
          title="Seal service"
          description="Seal documents on your own Codevibe Sign server with the Codevibe seal, instead of a certificate of your own. Your server sends only a fingerprint of each document; the document never leaves it."
        />
        <CardBody className="space-y-2 text-sm">
          <p>It takes three steps:</p>
          <ol className="list-decimal space-y-1 pl-5">
            <li>Send your organisation’s details below and wait for approval.</li>
            <li>
              {offer.included
                ? 'Your plan includes seals, so there is nothing to buy.'
                : 'Buy seal credits. One credit seals one document.'}
            </li>
            <li>
              Create an API key with the seal scope in{' '}
              <Link className="underline" href={`/dashboard/${slug}/settings/api-keys`}>
                API keys
              </Link>{' '}
              and set it on your server as <code>CODEVIBE_SEAL_API_KEY</code>. The service is at{' '}
              <code>{serviceUrl}</code>.
            </li>
          </ol>
        </CardBody>
      </Card>

      <Card data-testid="seal-verification">
        <CardHeader
          title="Business verification"
          description="We check who is sealing before the Codevibe seal goes on their documents. Every seal is made in the name you give here, and no other: it is shown on the public verify page as “Sealed by Codevibe for …”."
          action={
            status ? (
              <Badge tone={internal ? 'success' : TONES[status]}>
                {internal ? 'Internal' : SEAL_STATUS_TEXT[status].label}
              </Badge>
            ) : undefined
          }
        />
        <CardBody className="space-y-4">
          {verification && status ? (
            <div className="space-y-2 text-sm">
              <p role="status">{SEAL_STATUS_TEXT[status].text}</p>
              {verification.decisionNote && !internal ? (
                <p className="rounded-lg border border-line bg-surface-2 px-3 py-2">
                  <span className="font-semibold">Note from the reviewer:</span>{' '}
                  {verification.decisionNote}
                </p>
              ) : null}
              {!editing ? (
                <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-[160px_1fr]">
                  <dt className="text-muted">Organisation</dt>
                  <dd>{verification.organisationName}</dd>
                  <dt className="text-muted">{verification.taxIdKind.toUpperCase()}</dt>
                  <dd>{maskTaxId(verification.taxId)}</dd>
                  <dt className="text-muted">Contact</dt>
                  <dd>
                    {verification.contactName}, {verification.contactEmail}
                  </dd>
                  <dt className="text-muted">Sent</dt>
                  <dd>
                    <LocalTime iso={verification.submittedAt} format="day" />
                  </dd>
                </dl>
              ) : null}
              {canEdit && !editing ? (
                <Button variant="secondary" size="sm" onClick={() => setEditing(true)}>
                  {status === 'rejected' ? 'Correct and send again' : 'Change the details'}
                </Button>
              ) : null}
            </div>
          ) : null}

          {editing && canEdit ? (
            <form onSubmit={send} noValidate className="space-y-4">
              <Field
                label="Registered name of the organisation"
                hint="As on its GST or PAN registration."
                error={submit.errors.organisationName}
              >
                {(props) => (
                  <Input
                    {...props}
                    name="organisationName"
                    maxLength={160}
                    defaultValue={verification?.organisationName ?? ''}
                  />
                )}
              </Field>
              <div className="grid gap-4 sm:grid-cols-[160px_1fr]">
                <Field label="Tax id" error={submit.errors.taxIdKind}>
                  {(props) => (
                    <NativeSelect
                      {...props}
                      name="taxIdKind"
                      defaultValue={verification?.taxIdKind ?? 'gstin'}
                    >
                      <option value="gstin">GSTIN</option>
                      <option value="pan">PAN</option>
                    </NativeSelect>
                  )}
                </Field>
                <Field
                  label="GSTIN or PAN"
                  hint="For example 06AANCC6406C1ZX, or AANCC6406C."
                  error={submit.errors.taxId}
                >
                  {(props) => (
                    <Input
                      {...props}
                      name="taxId"
                      maxLength={15}
                      autoCapitalize="characters"
                      defaultValue={verification?.taxId ?? ''}
                    />
                  )}
                </Field>
              </div>
              <Field label="Contact person" error={submit.errors.contactName}>
                {(props) => (
                  <Input
                    {...props}
                    name="contactName"
                    maxLength={120}
                    defaultValue={verification?.contactName ?? ''}
                  />
                )}
              </Field>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Contact email" error={submit.errors.contactEmail}>
                  {(props) => (
                    <Input
                      {...props}
                      type="email"
                      name="contactEmail"
                      maxLength={254}
                      defaultValue={verification?.contactEmail ?? ''}
                    />
                  )}
                </Field>
                <Field label="Contact phone (optional)" error={submit.errors.contactPhone}>
                  {(props) => (
                    <Input
                      {...props}
                      type="tel"
                      name="contactPhone"
                      maxLength={20}
                      defaultValue={verification?.contactPhone ?? ''}
                    />
                  )}
                </Field>
              </div>
              <div className="flex justify-end gap-3">
                {verification ? (
                  <Button type="button" variant="secondary" onClick={() => setEditing(false)}>
                    Cancel
                  </Button>
                ) : null}
                <Button type="submit" pending={submit.pending}>
                  <BadgeCheck aria-hidden className="h-4 w-4" /> Send for review
                </Button>
              </div>
            </form>
          ) : null}
        </CardBody>
      </Card>

      <Card data-testid="seal-credits">
        <CardHeader
          title="Seal credits"
          description={
            internal
              ? 'This is an internal account: it seals without credits.'
              : offer.included
                ? 'Your plan includes seals, so no credits are used.'
                : 'One credit seals one document. Asking again for the same seal is not charged twice.'
          }
        />
        <CardBody className="space-y-4">
          <p className="flex items-baseline gap-2">
            <span className="font-display text-3xl font-semibold" data-testid="seal-balance">
              {credits}
            </span>
            <span className="text-sm text-muted">
              {credits === 1 ? 'credit' : 'credits'} left · {usage.total} sealed so far,{' '}
              {usage.last30Days} in the last 30 days
            </span>
          </p>
          {internal || offer.included ? null : offer.unavailable ? (
            <p className="text-sm text-muted">{UNAVAILABLE[offer.unavailable]}</p>
          ) : (
            <div className="space-y-3">
              <fieldset className="flex flex-wrap gap-2">
                <legend className="sr-only">Pack</legend>
                {offer.packs.map((option) => (
                  <label
                    key={option.credits}
                    className="flex cursor-pointer items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm has-checked:border-primary"
                  >
                    <input
                      type="radio"
                      name="seal-pack"
                      checked={pack === option.credits}
                      onChange={() => setPack(option.credits)}
                    />
                    <span>
                      <span className="font-medium">{option.credits} credits</span>
                      {option.price ? <span className="text-muted"> · {option.price}</span> : null}
                    </span>
                  </label>
                ))}
              </fieldset>
              <p className="text-sm text-muted">
                {offer.price} per seal, plus {offer.gstPercent}% GST.
                {offer.testMode ? ' Payments are in test mode: no money moves.' : ''}
              </p>
              {hasBillingDetails ? (
                <Button onClick={buy} pending={buying} disabled={pack === 0}>
                  <Stamp aria-hidden className="h-4 w-4" /> Buy {pack} credits
                </Button>
              ) : (
                <p className="text-sm">
                  Add your billing details first; they are printed on the tax invoice.{' '}
                  <Link className="underline" href={`/dashboard/${slug}/settings/billing`}>
                    Open Billing
                  </Link>
                </p>
              )}
              {message ? (
                <p role="alert" className="text-sm text-danger">
                  {message}
                </p>
              ) : null}
            </div>
          )}
          {history.length ? (
            <ul className="divide-y divide-line border-t border-line text-sm">
              {history.map((entry) => (
                <li key={entry.id} className="flex items-center justify-between gap-3 py-2">
                  <span>{ENTRY_LABELS[entry.kind]}</span>
                  <span className="text-muted">
                    {entry.kind === 'grant' ? '+' : '−'}
                    {entry.credits} · <LocalTime iso={entry.createdAt} format="day" />
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </CardBody>
      </Card>
    </>
  );
}
