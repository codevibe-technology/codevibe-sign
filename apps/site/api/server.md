---
title: 'sign-server: self-hosted e-signature server'
description: 'Reference for @codevibe_technology/sign-server, the HTTP API and runtime that stores envelopes, sends invitations and codes, fires webhooks and seals the PDFs.'
---

# @codevibe_technology/sign-server

The HTTP API and runtime for Codevibe Sign. It stores envelopes, mails signing links and
one-time codes, runs signing sessions, delivers signed webhooks and produces the sealed PDF
with its certificate page. It is a [Hono](https://hono.dev) app, so you can mount it in your
own server or run it on its own.

The rules (who signs when, reminders, expiry, the audit chain) come from
`@codevibe_technology/sign-core`; drawing, the certificate page and the PAdES seal come from
`@codevibe_technology/sign-pdf`.

## Install

```sh
pnpm add @codevibe_technology/sign-server
```

Node 22 or later. This package is source-available under the Elastic License 2.0; the libraries
are open source under Apache-2.0. See
[LICENSING.md](https://github.com/codevibe-technology/codevibe-sign/blob/main/LICENSING.md).

## Run it from the command line

```sh
npx @codevibe_technology/sign-server start --memory
```

`start --memory` keeps everything in memory, seals with a generated self-signed certificate and
prints emails, one-time codes and a fresh API key to the terminal, for local development.
Without `--memory`, `start` runs the same service as the Docker image from the
[same variables](/getting-started/docker); `--port`, `--host`, `--public-url`, `--database-url`,
`--files-dir` and `--seal <file.p12>` override theirs. Installed, the command is
`codevibe-sign-server`.

## Standalone example

```ts check
import { readFileSync } from 'node:fs';
import {
  createSignServer,
  listen,
  localFileStore,
  migrate,
  mailOtpSender,
  postgresStore,
  smtpMailer,
} from '@codevibe_technology/sign-server';

const store = postgresStore(process.env.DATABASE_URL!);
await migrate(store.sql);
const mailer = smtpMailer({ transport: process.env.SMTP_URL!, from: 'Sign <sign@example.com>' });

const sign = createSignServer({
  store,
  files: localFileStore('./data/files'),
  mailer,
  otp: mailOtpSender(mailer),
  sealer: { p12: readFileSync('./seal.p12'), passphrase: process.env.SEAL_PASSPHRASE! },
  apiKeys: [process.env.SIGN_API_KEY!],
  publicUrl: 'https://sign.example.com',
  webhooks: [
    { url: 'https://hr.example.com/hooks/sign', secret: process.env.HOOK_SECRET!, events: ['*'] },
  ],
});

await listen(sign.app, { port: 3000 });
setInterval(() => void sign.tick(), 60_000);
```

`startSignServer(config, overrides?)` does all of the above from one config object
(PostgreSQL, a files directory, SMTP, the seal certificate with optional `reason` and
`location`, API keys, the public URL and an optional `tickIntervalMs`) and returns
`{ server, listen(port, host?), close() }`. `overrides` replaces any built adapter or option,
for example `{ trustProxy: true, trustedProxyHops: 1 }`. `close()` stops accepting requests
and waits for running work before disconnecting.

## Secure defaults

These checks are on unless you turn them off, and each opt-out is meant for local
development only.

| What         | Default                                                                                                                                          | Opt-out                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Seal key     | Opened at start-up; the server refuses to start with an unreadable, expired, under-2048-bit RSA or SHA-1 certificate.                            | `sealer.allowWeakKey: true`                                                    |
| Sealed files | Verified with `verify()` against the operator certificate before they are stored. Add old certificates after a rotation in `sealer.trust`.       | none                                                                           |
| Webhook URLs | `https` on a host name; each delivery resolves it, refuses private and reserved addresses, connects to the checked address, no redirects.        | `webhookSecurity: { allowInsecure: true }` or `allowHosts`                     |
| Client IP    | The socket address. Behind your proxies, the `X-Forwarded-For` entry `trustedProxyHops` (default 1) from the right.                              | `trustProxy: true` turns the header on                                         |
| API keys     | Hashed with SHA-256 at start-up and compared in constant time. Pass `{ id, sha256 }` to keep plain keys out of the config.                       | none                                                                           |
| Logs         | Signing tokens, codes, session values, credentials and bodies are removed from every line. `accessLog: true` adds one redacted line per request. | none                                                                           |
| OTP          | 5 codes per 15 minutes and 10 per recipient over the envelope's life; each new code replaces the last; checks are saved atomically.              | `limits.otpCodesPerRecipient`                                                  |
| Signed dates | Dates on signed documents are in UTC; the certificate page shows UTC and, with a zone set, the local time next to it.                            | `timeZone: 'Asia/Kolkata'` (`TIME_ZONE`), or `workspaceTimeZone` per workspace |

## A seal key held somewhere else

`sealer` takes a key file, or a signer for a key this server cannot read: one on a hardware
token, in a key service, or on another server that signs for this one.

```ts
import type { SealProvider } from '@codevibe_technology/sign-server';

const signer: SealProvider = {
  kind: 'key-service',
  // Not called by the server: it uses `certificates` below.
  certificateChain: async () => [],
  // RSASSA-PKCS1-v1_5 with SHA-256 over `data`, made by the key of the seal certificate.
  sign: async (data) => keyService.sign('seal-key', data),
};

const sign = createSignServer({
  // ...
  sealer: { signer, certificates: [sealCertificatePem] },
});
```

Give exactly one of `{ p12, passphrase }` and `{ signer, certificates }`. `certificates` is the
seal certificate first, then the certificates that issued it, as PEM or DER; it is checked at
start-up like a key file's, and sealed files are verified against its first certificate.

The server builds the signature itself. `sign(data)` gets the signed attributes of one
signature, a few hundred bytes that hold the SHA-256 of the file and of the certificate, so the
document never leaves the server and the key never comes to it.

A signer that seals for servers it does not trust should not sign bytes they built. Give it
`signDocumentDigest(sha256)` instead: it gets only the SHA-256 of the document bytes, builds
the signed attributes itself and returns `{ signedAttributes, signature }`. The server then
checks that the attributes are a seal's attributes for this document and this certificate and
nothing more, and embeds them unchanged. On the side that holds a key file,
`p12Signer().sealDocumentDigest(sha256, { signingTime })` from `sign-pdf` builds and signs
them. The Codevibe seal service works this way.

When `sign` throws, the seal job fails and is retried, and no file is stored: the envelope stays
completed without a sealed file until the signer answers. A failure that is not a `SignError`
means the signer could not be reached; such a job is never dropped, `tick()` tries it again at
least once an hour for as long as it takes. A `SignError` the signer throws is a refusal and
follows the usual retries (see Background work). A signature the seal certificate did not make
is refused before anything is written.

### The Codevibe seal service

`codevibeSealer()` returns such a sealer for the Codevibe seal service, which seals for
verified organisations that hold no certificate of their own:

```ts
import { codevibeSealer, createSignServer } from '@codevibe_technology/sign-server';

const sign = createSignServer({
  // ...
  sealer: await codevibeSealer({ apiKey: process.env.CODEVIBE_SEAL_API_KEY! }),
});
```

It reads the seal certificate from the service once, at start-up, and sends one digest per
seal. A service that is down, or that refuses (no credits, not verified), leaves the seal
pending and retried; the server never seals with another key. With the standalone server set
`CODEVIBE_SEAL_API_KEY` in place of `SEAL_P12_BASE64`. See
[Seal with the Codevibe seal service](/guides/codevibe-seal).

## OpenAPI

The whole HTTP API is described in [`openapi.yaml`](https://github.com/codevibe-technology/codevibe-sign/blob/main/packages/server/openapi.yaml),
an OpenAPI 3.1 document with every route, schema, error code and the webhook payload. Each
server serves it, without authentication, at `GET /v1/openapi.json`. Try the routes in the
[interactive reference](/http-api/reference), or import the
[Postman collection](/codevibe-sign.postman_collection.json).

## Sending

All sender routes need `Authorization: Bearer <api key>`. POST routes accept an
`Idempotency-Key` header: a retry with the same key and body gets the first response back.

| Route                                                 | What it does                                                                                            |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `POST /v1/envelopes`                                  | Create a draft (JSON with base64 documents, or multipart).                                              |
| `GET /v1/envelopes/:id`                               | The envelope.                                                                                           |
| `PATCH /v1/envelopes/:id`                             | Change a draft: title, message, routing, recipients, fields.                                            |
| `POST /v1/envelopes/:id/send`                         | Send it; the first signers get their links.                                                             |
| `POST /v1/envelopes/:id/void`                         | Withdraw it (`{ "reason": "..." }`).                                                                    |
| `GET /v1/envelopes/:id/events`                        | The audit log and whether its hash chain is intact.                                                     |
| `GET /v1/envelopes/:id/documents/:docId`              | The sealed PDF once complete, else the original (`?version=`).                                          |
| `GET /v1/envelopes/:id/documents/:docId/verification` | `verify()` on the stored sealed file: `{ valid, reason, signer, signedAt, certificateSha256, sha256 }`. |
| `GET /v1/envelopes/:id/certificate`                   | Hashes, recipients and their actions, as JSON.                                                          |

```json
{
  "title": "Offer letter",
  "send": true,
  "documents": [{ "key": "offer", "name": "offer.pdf", "content": "<base64>" }],
  "recipients": [
    { "key": "asha", "name": "Asha Rao", "email": "asha@example.com", "auth": "email_otp" },
    { "key": "hr", "name": "HR", "email": "hr@example.com", "role": "viewer" }
  ],
  "fields": [
    {
      "recipient": "asha",
      "type": "signature",
      "page": 0,
      "x": 72,
      "y": 640,
      "width": 180,
      "height": 48
    }
  ]
}
```

Field boxes are in PDF points from the top-left corner of the page. For multipart uploads,
send the same JSON in a form field named `envelope` and the files as `documents`.

## Signing

[Add the React signing view](/guides/react-signing-view) shows a signing page built on these
routes.

Signing links point at `GET /sign/:token` on `publicUrl` (route that path to this server, or
set `signingUrl`). That request only reads: it stores the token in an HttpOnly,
SameSite=Strict `cvsign_link` cookie and redirects to `signingPageUrl` (default
`${publicUrl}/sign`), a URL without the token, so the token stays out of history, `Referer`
headers and the page's logs. The page then calls the routes below with `link` in place of
the token, for example `GET /v1/sign/link`, from the same origin. Mail scanners that open
links first change nothing: a recipient is marked as having viewed only when the page posts
`/view`.

The routes also accept the token itself in the path. Anything not shaped like an issued token
(43 base64url characters) is refused with `TOKEN_INVALID` before it is hashed or looked up.
Tokens are stored only as hashes and stop working once the signer has acted or the envelope
is completed, declined, voided or expired.

| Route                                  | What it does                                                  |
| -------------------------------------- | ------------------------------------------------------------- |
| `GET /v1/sign/:token`                  | The envelope basics and this signer's own fields.             |
| `GET /v1/sign/:token/documents/:docId` | The original PDF.                                             |
| `POST /v1/sign/:token/otp`             | Send a one-time code (OTP recipients).                        |
| `POST /v1/sign/:token/otp/verify`      | `{ "code" }`; sets a 30-minute session cookie and returns it. |
| `POST /v1/sign/:token/view`            | Record that the signer opened the document.                   |
| `POST /v1/sign/:token/submit`          | `{ "consent": true, "values": [{ "fieldId", "value" }] }`.    |
| `POST /v1/sign/:token/decline`         | `{ "reason": "..." }`.                                        |

OTP recipients must verify before they can read the document or act. Send the session as
the `cvsign_session` cookie or the `X-Sign-Session` header. Each new code replaces the
previous one; after 10 codes for one envelope, `POST /otp` answers `OTP_LOCKED` with
`details.reason: 'too_many_codes'` and the sender has to send the envelope again.

## Aadhaar eSign

Pass `esign` to let a recipient with `auth: 'aadhaar'` sign through an eSign provider. Without
it, an envelope with such a recipient cannot be sent (`ESIGN_UNAVAILABLE`).

| Option                   | What it does                                                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `provider(workspaceId)`  | The `EsignProvider` a workspace signs with, or null: your own account, or one built from the workspace's credentials.                |
| `available(workspaceId)` | Why the workspace cannot eSign now (`{ reason, message, signerMessage? }`), or null. Asked at send and again when the signer starts. |
| `onStart(input)`         | Called before the provider, for example to reserve a credit. Throw `SignError('ESIGN_UNAVAILABLE', message, { reason })` to refuse.  |
| `onEnd(input)`           | Called once per outcome (`signed`, `declined`, `expired`, `failed`) with the same `ref`. Retried by `tick()` until it returns.       |
| `sessionTtlMs`           | How long the server waits for a started eSign. Default 24 hours, never past the envelope's expiry.                                   |
| `pollIntervalMs`         | Ask the provider about each open request this often from `tick()`, at least 30 000. Off by default. See below.                       |
| `pollBatch`              | Most requests one `tick()` asks about. Default 20.                                                                                   |

The signing page posts the signer's values to `POST /v1/sign/:token/esign` and sends them to
the `signUrl` it answers. The provider reports to `POST /v1/esign/webhooks/<provider>`; the
page can also poll `GET /v1/sign/:token/esign`. The seal is added after the provider's
signature without rewriting its file, and the signing certificate is a separate sealed PDF
(`?version=certificate`). See [Aadhaar eSign with Leegality](/guides/aadhaar-leegality) for the
flow and its rules.

A server the provider's webhooks cannot reach, for example one inside a company network, sets
`pollIntervalMs`. Each `tick()` then asks the provider (`fetchStatus`) about open requests
that have waited that long since they were last asked about, and acts on the answer exactly
as on a verified webhook: a signature completes the signer, a decline declines the envelope,
and a failure or expiry is recorded so the signer can start again. A webhook and a poll that
report the same outcome act once. A provider without `fetchStatus` is only checked for the
signed file. Polling needs the store's `claimPoll`, which the built-in stores have (migration
`0007_esign_poll` adds its column); a custom store without it is never polled.

## Certificate brand

`certificateBrand(workspaceId)` returns the brand drawn in place of the Codevibe Sign logo on a
workspace's signing certificates and audit trails, including the certificate and audit trail
file that goes with an Aadhaar eSign: `{ name, logo? }`, where `logo` is vector paths or a PNG
(see [sign-pdf](/api/pdf)). It is
read each time one of those files is drawn. Return null, or leave the option out, to keep the
default logo.

```ts
const sign = createSignServer({
  // ...
  certificateBrand: async () => ({
    name: 'Acme HR',
    logo: { type: 'png', bytes: readFileSync('./brand/logo.png') },
  }),
  sealer: { p12, passphrase, reason: 'Sealed by Acme HR' },
});
```

The seal's reason, which PDF readers show, is `sealer.reason`.

## Errors

Every error is JSON: `{ "error": { "code", "message", "details"? } }`. Codes are the
`SignError` codes from core plus `UNAUTHORIZED`, `NOT_FOUND`, `CONFLICT` and `INTERNAL`.
Validation errors list each problem in `details.issues` as `{ path, message }`, for example
`recipients[1].email`. Stack traces never leave the server.

## Webhooks

Each delivery is a POST with the event, envelope id, status and recipients, signed as
`x-codevibe-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. Check it
with `verifyWebhook(secret, header, rawBody)`; see [Webhooks](/guides/webhooks). Failed
deliveries are retried from an outbox with backoff (30 s up to 12 h, nine attempts in all).

Target URLs are checked when the server starts and again before every delivery: `https`
only, no credentials, no privileged port other than 443, no bare IP address. The host is
resolved and refused if any address is loopback, private, link-local (`169.254.0.0/16`,
cloud metadata), CGNAT, multicast or reserved, including the IPv6 forms; the request then
goes to the address that was checked, with a 5 s connect and 10 s total timeout, no
redirects, and at most 64 KB of the answer read. `checkWebhookUrl` and `isPublicAddress` are
exported for checking URLs when integrators register them.

`webhookSecurity` adjusts this:

- `allowHosts: ['hooks.example.com', '.internal.example.com']`: only these hosts (a leading
  dot matches subdomains), trusted wherever they resolve;
- `allowInsecure: true`: also `http://`, IP hosts and private addresses, for a receiver on
  your machine during development;
- `lookup`: your own resolver.

If you pass `fetch`, deliveries use it; the URL and addresses are still checked, but the
connection cannot be pinned to the checked address.

### Format, brand and timing

Events about one recipient (viewed, signed, declined, invited, reminded and the like) name
them in `data.recipient`, with the same fields as `data.envelope.recipients`. Events about the
whole envelope, such as `envelope.sent`, have no `data.recipient`.

`webhookFormat` changes what deliveries look like. Every part is optional, and without it
deliveries are exactly as described above.

<!-- check:
import type { SignServerOptions } from '@codevibe_technology/sign-server';
-->

```ts check
const options: Pick<SignServerOptions, 'webhookFormat' | 'webhookEffects'> = {
  webhookFormat: {
    // Keep email addresses out of every body; the recipient id is always sent.
    recipientFields: ['name', 'role', 'status', 'actedAt'],
    // Or shape the body yourself. id, type and createdAt are always the server's.
    body: ({ event, envelope, recipient, body }) => ({
      ...body,
      data: { event, documentId: envelope?.id ?? null, signer: recipient?.name ?? null },
    }),
    name: 'Acme HR', // in the test event's message
    signatureHeader: 'x-acme-signature',
    deliveryHeader: 'x-acme-delivery',
    userAgent: 'acme-hr-webhooks',
  },
  // Never hold a signer's request for a slow receiver, even with effects: 'await'.
  webhookEffects: 'background',
};
```

- `recipientFields` limits the recipient details in `data.envelope.recipients` and
  `data.recipient` to `name`, `email`, `role`, `status` and `actedAt` as listed. The default is
  all of them.
- `body({ event, workspaceId, envelope, recipient, body })` runs once per delivery when the
  event happens, and for test events (`envelope` is null) and rebuilt redeliveries. Its result
  is signed and frozen, so retries send the same bytes. Keep it quick. If it throws, the
  delivery carries a minimal body (`id`, `type`, `createdAt`, the envelope id and status, and
  the recipient id) and the error is logged.
- `signatureHeader`, `deliveryHeader` and `userAgent` replace `x-codevibe-signature`,
  `x-codevibe-delivery` and `codevibe-sign-webhooks`. Receivers pass the value of the renamed
  header to `verifyWebhook`, or all the request headers and its name:
  `verifyWebhook(secret, req.headers, rawBody, { header: 'x-acme-signature' })`.

`webhookEffects` decides when deliveries are sent, apart from the other effects. By default it
follows `effects`. `background` sends them just after the response, so a receiver that takes
the full 10 seconds never slows a signer down; `queue` leaves them for the next `tick()`;
`await` sends them before the response. Each delivery is saved with the change either way and
retried by `tick()` if it fails.

Every `onWebhookDelivery` report also carries `envelopeId` and `recipientId`. With them a
delivery log can skip the body, and with it the recipient details, and still redeliver:

<!-- check:
import type { SignServer, WebhookDeliveryReport } from '@codevibe_technology/sign-server';
declare const sign: SignServer;
declare const report: WebhookDeliveryReport;
-->

```ts check
await sign.redeliverWebhook({
  workspaceId: report.workspaceId,
  url: report.url,
  deliveryId: report.deliveryId,
  event: report.event,
  envelopeId: report.envelopeId!,
  recipientId: report.recipientId ?? null,
});
```

Without `body`, the body is built again from the envelope as it is now, with `webhookFormat`
applied, under the same delivery id and with `createdAt` set to now. It throws
`ENVELOPE_NOT_FOUND` when the envelope is not in that workspace.

## Background work

Invitations, reminders, completion copies, webhooks and sealing are jobs in the store.
They run right after the request (`effects: 'await'`, the default) or just after the
response (`'background'`), and `tick()` retries the ones that failed. Webhooks can be set
apart with `webhookEffects`; see [Webhooks](#webhooks). Call `tick()` every
minute: it also sends due reminders and expires envelopes.

## Adapters

- Stores: `memoryStore()`, `postgresStore(urlOrSql)` with `migrate(sql)`. Migrations are
  also exported as `migrations` for your own tooling. A custom `ServerStore` must make
  `issueOtp` and `updateOtp` atomic and refuse a second audit event with the same `seq`.
  Where the server already knows the workspace, it passes it to your store: `load(id, scope)`
  and `listEvents(id, scope)` get `{ workspaceId }`, and `commit` gets `options.workspaceId` on
  every save, not only the first. Use it, for example, to set a tenant context; it never
  changes which envelope a call finds. Reads made before any workspace is known (a signing
  link, a job, public verify) come without it.
- Files: `localFileStore(dir)`, `memoryFileStore()`.
- Mail: `smtpMailer({ transport, from, messageIdDomain })`, `consoleMailer()`.
- OTP: `mailOtpSender(mailer)`, `consoleOtpSender()`. Bring your own `OtpSender` for SMS.
- Rate limits: `memoryRateLimiter()`. Pass a shared `RateLimiter` when running more than
  one process, and set `sessionSecret` so sessions work across them.

## Logs

`logger` receives errors and warnings, and with `accessLog: true` one `info` line per request
(method, path, status, milliseconds). Everything is redacted before it reaches the logger:
the signing token segment becomes `:token`, query strings are dropped, bearer keys and
anything that looks like a signing token are replaced, and fields such as `authorization`,
`cookie`, `code`, `body` and `value` are removed.
