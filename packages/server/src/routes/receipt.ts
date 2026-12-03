import { SignError, hasActed } from '@codevibe_technology/sign-core';
import { Hono, type Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { pdfResponse } from '../http/body';
import { clientIp } from '../http/client';
import { enforce } from '../http/rate-limit';
import { RECEIPT_COOKIE, RECEIPT_HEADER, verifyReceipt } from '../http/session';
import { auditTrailFile, certificateWithAuditTrailName } from '../runtime/audit-trail';
import type { Runtime } from '../runtime/context';
import {
  certificateFileKey,
  certificatesWithAuditTrail,
  sealedFileKey,
  separateCertificates,
} from '../runtime/seal';
import { DEFAULT_WORKSPACE } from '../tenancy';
import { receiptView } from '../views';

const receiptInvalid = () =>
  new SignError('TOKEN_INVALID', 'This receipt is no longer valid. Your copy was emailed to you.');

/**
 * `/v1/sign/receipt`: what a recipient can do after signing, with the receipt the submit call
 * handed back (cookie or `X-Sign-Receipt`). They can follow the envelope to completion and
 * download the sealed copy, and nothing else: the signing link itself stops working once they
 * have acted.
 */
export function receiptRoutes(rt: Runtime) {
  const app = new Hono();

  async function resolve(c: Context) {
    const now = rt.clock.now();
    await enforce(rt.limiter, `ip:${clientIp(c, rt)}`, rt.limits.ipRequestsPerMinute, 60_000, now);
    const value = c.req.header(RECEIPT_HEADER) ?? getCookie(c, RECEIPT_COOKIE);
    const claims = verifyReceipt(rt.sessionSecret, value, now);
    if (!claims) throw receiptInvalid();
    const stored = await rt.store.load(claims.envelopeId);
    const recipient = stored?.envelope.recipients.find((r) => r.id === claims.recipientId);
    if (!stored || !recipient || !hasActed(recipient)) throw receiptInvalid();
    return { ...stored, recipient };
  }

  async function sealedIds(envelopeId: string, workspaceId: string | undefined) {
    const events = await rt.store.listEvents(envelopeId, {
      workspaceId: workspaceId ?? DEFAULT_WORKSPACE,
    });
    return {
      sealed: new Set(
        events
          .filter((e) => e.action === 'document.sealed')
          .map((e) => String(e.data?.documentId ?? '')),
      ),
      certificates: separateCertificates(events),
      withTrail: certificatesWithAuditTrail(events),
    };
  }

  app.get('/', async (c) => {
    const { envelope, recipient, workspaceId } = await resolve(c);
    const { sealed, certificates, withTrail } = await sealedIds(envelope.id, workspaceId);
    return c.json(
      receiptView(
        envelope,
        recipient,
        workspaceId ?? DEFAULT_WORKSPACE,
        sealed,
        certificates,
        withTrail,
      ),
    );
  });

  app.get('/documents/:docId', async (c) => {
    const { envelope, workspaceId } = await resolve(c);
    const document = envelope.documents.find((d) => d.id === c.req.param('docId'));
    if (!document) throw new SignError('ENVELOPE_NOT_FOUND', 'Document not found');
    const file = c.req.query('file');
    if (file === 'audit-trail') {
      if (envelope.status !== 'completed') {
        throw new SignError('INVALID_STATE', 'The audit trail is ready once everyone has acted');
      }
      const trail = await auditTrailFile(rt, envelope, workspaceId);
      if (!trail) throw new SignError('INVALID_STATE', 'This server cannot draw an audit trail');
      return pdfResponse(c, trail, envelope.title, 'audit-trail');
    }
    const certificate = file === 'certificate';
    const key = certificate ? certificateFileKey : sealedFileKey;
    const sealed =
      envelope.status === 'completed' ? await rt.files.get(key(envelope.id, document.id)) : null;
    if (!sealed) throw new SignError('INVALID_STATE', 'The signed copy is not ready yet');
    const withTrail =
      certificate && (await sealedIds(envelope.id, workspaceId)).withTrail.has(document.id);
    return pdfResponse(
      c,
      sealed,
      document.name,
      withTrail
        ? { filename: certificateWithAuditTrailName(envelope) }
        : certificate
          ? 'certificate'
          : 'sealed',
    );
  });

  return app;
}
