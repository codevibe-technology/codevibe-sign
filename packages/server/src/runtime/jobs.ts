import { SignError, type Effect, type Envelope } from '@codevibe_technology/sign-core';
import type { Job } from '../store/types';
import type { Runtime } from './context';
import { runNotify, type NotifyPayload } from './notify';
import { runSeal, type SealPayload } from './seal';
import type { AuditAction, PendingAuditEvent } from '@codevibe_technology/sign-core';
import {
  attemptWebhook,
  eventWebhookBody,
  reportWebhook,
  webhookTargetsFor,
  type WebhookPayload,
} from './webhooks';

/** How long a claimed job is hidden from other workers. */
export const JOB_LEASE_MS = 5 * 60 * 1000;
/** Delay before each retry; a job that fails once more than this list is long is dropped. */
export const RETRY_DELAYS_MS = [
  30_000,
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
  60 * 60_000,
  3 * 60 * 60_000,
  6 * 60 * 60_000,
  12 * 60 * 60_000,
];

/**
 * The one recipient an action is about in this change, for example who signed. None when the
 * action has no recipient or names more than one, like invitations to several signers.
 */
function recipientOf(events: readonly PendingAuditEvent[], action: AuditAction): string | null {
  let found: string | null = null;
  for (const event of events) {
    if (event.action !== action) continue;
    if (!event.recipientId || (found !== null && found !== event.recipientId)) return null;
    found = event.recipientId;
  }
  return found;
}

/**
 * Turns transition effects into jobs. Completion copies wait for the seal job so the
 * sealed files can be attached. Jobs start leased, because the request that created
 * them runs them straight away; `tick()` picks them up only if that run never finishes.
 * With `webhookEffects: 'queue'` webhook jobs are due at once instead, for the next tick.
 */
export async function effectsToJobs(
  rt: Runtime,
  envelope: Envelope,
  effects: Effect[],
  workspaceId: string,
  events: readonly PendingAuditEvent[] = [],
): Promise<Job[]> {
  const now = rt.clock.now();
  const targets = effects.some((e) => e.kind === 'webhook')
    ? await webhookTargetsFor(rt, workspaceId)
    : [];
  const job = (kind: Job['kind'], payload: object) => makeJob(rt, kind, payload);

  const sealing = effects.some((e) => e.kind === 'seal');
  const afterSeal: NotifyPayload[] = [];
  const jobs: Job[] = [];
  for (const effect of effects) {
    if (effect.kind === 'notify') {
      const payload: NotifyPayload = {
        envelopeId: envelope.id,
        recipientId: effect.recipientId,
        reason: effect.reason,
      };
      if (effect.reason === 'completed_copy' && sealing) afterSeal.push(payload);
      else jobs.push(job('notify', payload));
    } else if (effect.kind === 'webhook') {
      const recipientId = recipientOf(events, effect.event);
      for (const target of targets) {
        if (!target.events.includes('*') && !target.events.includes(effect.event)) continue;
        const deliveryId = rt.ids.id();
        const body = await eventWebhookBody(rt, {
          deliveryId,
          event: effect.event,
          workspaceId,
          envelope,
          recipientId,
          now,
        });
        const payload: WebhookPayload = {
          url: target.url,
          workspaceId,
          deliveryId,
          body,
          event: effect.event,
          envelopeId: envelope.id,
          ...(recipientId ? { recipientId } : {}),
        };
        jobs.push(makeJob(rt, 'webhook', payload, rt.webhookEffects !== 'queue'));
      }
    }
  }
  if (sealing) {
    const payload: SealPayload = { envelopeId: envelope.id, afterSeal };
    jobs.unshift(job('seal', payload));
  }
  return jobs;
}

/**
 * Runs the jobs of a saved change as `effects` says. Webhook jobs follow `webhookEffects`
 * when it differs: sent after the response, or left for `tick()`.
 */
export async function dispatchJobs(rt: Runtime, jobs: Job[]): Promise<void> {
  if (jobs.length === 0) return;
  if (rt.webhookEffects === rt.effects) return runIn(rt, rt.effects, jobs);
  const hooks = jobs.filter((j) => j.kind === 'webhook');
  const rest = jobs.filter((j) => j.kind !== 'webhook');
  // Started first, so background deliveries do not wait for the awaited effects.
  if (rt.webhookEffects === 'background') await runIn(rt, 'background', hooks);
  await runIn(rt, rt.effects, rest);
  if (rt.webhookEffects === 'await') await runIn(rt, 'await', hooks);
}

async function runIn(rt: Runtime, mode: 'await' | 'background', jobs: Job[]): Promise<void> {
  if (jobs.length === 0) return;
  if (mode === 'await') {
    await runJobs(rt, jobs);
    return;
  }
  const run = runJobs(rt, jobs)
    .catch((err: unknown) => rt.logger.error('background jobs failed', { error: describe(err) }))
    .finally(() => rt.inflight.delete(run));
  rt.inflight.add(run);
}

export async function runJobs(rt: Runtime, jobs: Job[]): Promise<number> {
  let failed = 0;
  for (const job of jobs) {
    if (!(await runJob(rt, job))) failed++;
  }
  return failed;
}

/** A seal waiting for its signer is tried again at least this often, for as long as it takes. */
export const SIGNER_RETRY_MS = 60 * 60_000;

/**
 * The seal failed because the signer that holds the key could not be used: a remote signing
 * service that is unreachable, a token that is unplugged. Nothing is wrong with the document,
 * so the job must not be given up on: the envelope would stay completed and never be sealed.
 */
export function signerUnavailable(err: unknown): boolean {
  return (
    err instanceof SignError &&
    err.code === 'SEAL_FAILED' &&
    err.details?.reason === 'signer_unavailable'
  );
}

function retryTime(rt: Runtime, job: Job, err?: unknown): Date | null {
  const listed = RETRY_DELAYS_MS[job.attempts];
  const delay =
    job.kind === 'seal' && signerUnavailable(err)
      ? Math.min(listed ?? SIGNER_RETRY_MS, SIGNER_RETRY_MS)
      : listed;
  return delay === undefined ? null : new Date(rt.clock.now().getTime() + delay);
}

async function runJob(rt: Runtime, job: Job): Promise<boolean> {
  try {
    await handle(rt, job);
    await rt.store.completeJob(job.id);
    return true;
  } catch (err) {
    const retryAt = retryTime(rt, job, err);
    await rt.store.failJob(job.id, describe(err), retryAt);
    const meta = { job: job.id, kind: job.kind, attempt: job.attempts + 1, error: describe(err) };
    if (retryAt) rt.logger.warn('job failed, will retry', meta);
    else rt.logger.error('job failed for the last time', meta);
    return false;
  }
}

function handle(rt: Runtime, job: Job): Promise<void> {
  switch (job.kind) {
    case 'notify':
      return runNotify(rt, job.payload as unknown as NotifyPayload);
    case 'webhook':
      return runWebhook(rt, job);
    case 'seal':
      return runSeal(rt, job.payload as unknown as SealPayload, (more) =>
        rt.store.enqueue(more).then(() => dispatchJobs(rt, more)),
      );
  }
}

async function runWebhook(rt: Runtime, job: Job): Promise<void> {
  const payload = job.payload as unknown as WebhookPayload;
  const { report, error } = await attemptWebhook(rt, payload, job.attempts + 1, retryTime(rt, job));
  await reportWebhook(rt, report);
  if (error !== null) throw error;
}

export function makeJob(rt: Runtime, kind: Job['kind'], payload: object, leased = true): Job {
  const now = rt.clock.now().getTime();
  return {
    id: rt.ids.id(),
    kind,
    payload: { ...payload },
    attempts: 0,
    runAt: new Date(leased ? now + JOB_LEASE_MS : now),
  };
}

/** The failure in one line; for a signer that could not be used, with what the signer said. */
function describe(err: unknown): string {
  if (signerUnavailable(err)) {
    const cause = (err as SignError).details?.cause;
    if (typeof cause === 'string' && cause !== '') return `${(err as SignError).message} ${cause}`;
  }
  return err instanceof Error ? err.message : String(err);
}
