---
title: 'Seal with the Codevibe seal service'
description: 'Seal documents on your own Codevibe Sign server with the Codevibe seal, without holding a certificate: what it is, how to get verified, and how to set it up.'
---

# Seal with the Codevibe seal service

A self-hosted Codevibe Sign server needs a certificate to seal completed documents. You can
bring your own, or let the Codevibe seal service seal for you: your server sends the SHA-256
digest of the document to `sign.codevibe.in`, gets a signature back and builds the sealed PDF
itself.

- **Your documents stay on your server.** Only the SHA-256 digest of the document is sent. No
  document, file name or signer detail leaves your server.
- **The seal key stays with Codevibe.** It is never sent anywhere, and it signs only what the
  service itself builds around your digest: the content type, the digest, the service's own
  time and its certificate. It cannot be made to sign anything else.
- **The seal is in your organisation's name.** Every seal is made for the organisation that
  was verified for your account. A request cannot name anybody else.
- **Anyone who has the file can check it.** A file sealed this way verifies on
  [sign.codevibe.in/verify](https://sign.codevibe.in/verify), which reads "Sealed by Codevibe
  for _your organisation_ on _date_".

Nothing changes for a server that already seals with its own certificate. The seal service is
used only when you set it up.

## 1. Get verified

The seal carries Codevibe's name, so Codevibe checks who it seals for.

1. Create an account on [sign.codevibe.in](https://sign.codevibe.in).
2. Open **Settings, Seal service** and send your organisation's registered name, its GSTIN or
   PAN, and a contact person. Whoever manages billing for the account can do this.
3. Wait for approval. The page shows the status, and Codevibe writes to the contact person if
   anything is missing.

## 2. Add seal credits

Each seal uses one seal credit. Buy a pack on the same page; the tax invoice arrives by email.
A seal that could not be made is not charged, and asking again for the same seal is never
charged twice.

## 3. Create an API key with the seal scope

In **Settings, API keys**, create a key and tick **Codevibe seal**. A key with only this scope
can ask for seals and nothing else: it cannot read or send envelopes. Keep it like a password.

Only the owner of the account can create a key with this scope, because it seals in the name
of the account and uses its seal credits. If a workspace is transferred to another account,
its seal keys are revoked at that moment; the new owner creates new ones.

## 4. Point your server at the service

With the Docker image or `npx @codevibe_technology/sign-server start`, set:

```sh
CODEVIBE_SEAL_API_KEY=cvs_...           # the key from step 3
```

and leave `SEAL_P12_BASE64` and `SEAL_P12_PASSPHRASE` unset. Setting both a certificate and a
seal service key is refused at start-up: a server seals with one or the other, never a mix.

In code:

```ts
import { codevibeSealer, createSignServer } from '@codevibe_technology/sign-server';

const sign = createSignServer({
  // ...
  sealer: await codevibeSealer({ apiKey: process.env.CODEVIBE_SEAL_API_KEY! }),
});
```

| Variable                                     | Required | Notes                                                                                                                        |
| -------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `CODEVIBE_SEAL_API_KEY`                      | yes      | An API key with the seal scope. Never logged.                                                                                |
| `CODEVIBE_SEAL_FOR`                          | no       | Leave it unset. If set, it must be your verified organisation name; any other name is refused.                               |
| `CODEVIBE_SEAL_URL`                          | no       | The service address. Default `https://sign.codevibe.in/api`. Must be `https`.                                                |
| `CODEVIBE_SEAL_CERTIFICATES_BASE64`          | no       | The seal certificate as base64 PEM, to start without asking the service for it. Normally leave this unset.                   |
| `CODEVIBE_SEAL_PREVIOUS_CERTIFICATES_BASE64` | no       | Certificates the service sealed with before, as base64 PEM, when you pin the one above. Files sealed with them still verify. |

## When the service cannot be reached

Signing never waits for the seal. If the service is down, slow or refuses a request, the
envelope stays completed with its seal pending, and your server tries again on its own, at
least once an hour, until the seal is made. It never seals with another key in the meantime.

What a refusal means:

| Answer                 | What to do                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `400 bad_request`      | The request is wrong. Most often `sealedFor` names somebody other than your verified organisation: leave it out. |
| `401 unauthorized`     | The key is wrong or was revoked. Create a new one and restart.                                                   |
| `402 payment_required` | No seal credits left. Buy a pack; pending seals go through on the next try.                                      |
| `403 not_verified`     | The verification is not approved yet.                                                                            |
| `403 scope_missing`    | The key has no seal scope.                                                                                       |
| `403 suspended`        | Sealing is switched off for the account. Write to hello@codevibe.in.                                             |
| `429 rate_limited`     | Too many requests. Your server waits and tries again.                                                            |
| `503 seal_unavailable` | The service cannot seal right now. Your server tries again.                                                      |

A seal can take a second longer than usual: if the same document digest was sealed in the
very same second under another request, the service waits for the next second and then seals
yours, so each seal has a time of its own.

The reason is written to your server's log with each failed try. The API key is never logged.

If Codevibe replaces its seal certificate, files sealed before stay valid: the service lists
its earlier certificates, and your server trusts them. Restart your server to pick up the new
certificate; until then new seals stay pending.

## The API, if you build your own client

`POST https://sign.codevibe.in/api/v1/seal/sign` with `Authorization: Bearer <key>`:

```json
{
  "documentDigest": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "algorithm": "RSASSA-PKCS1-v1_5-SHA256",
  "requestId": "0b0e4d5c-6f3a-4c1e-9a55-1f2e3d4c5b6a"
}
```

`documentDigest` is the SHA-256 of the document bytes the seal covers (for a PDF, the bytes of
its `ByteRange`), as 64 lowercase hexadecimal characters. It is the value that becomes the
message digest of the signature. It is not a digest of signed attributes: you do not build
those, the service does. `requestId` is a UUID you choose, one per seal: sending the same
request again returns the same seal and is not charged again, and using the id for another
digest is refused with `409 replay`. Unknown fields are refused.

`sealedFor` is optional and best left out: the seal is always for the verified organisation of
your account. Sending that same name is accepted; any other name is refused with
`400 bad_request`.

The service builds the CMS signed attributes itself: content type `id-data`, your digest as
the message digest, `signingTime` by its own clock, and `signingCertificateV2` for its
current certificate. It signs them and returns them with the signature:

```json
{
  "requestId": "0b0e4d5c-6f3a-4c1e-9a55-1f2e3d4c5b6a",
  "sealId": "seal_...",
  "algorithm": "RSASSA-PKCS1-v1_5-SHA256",
  "documentDigest": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "signedAttributes": "base64 of the DER SET OF Attribute...",
  "signature": "base64...",
  "certificateChain": ["-----BEGIN CERTIFICATE-----..."],
  "certificateSha256": "...",
  "loggedAt": "2026-12-05T10:00:00.000Z"
}
```

Put `signedAttributes` into the `SignerInfo` unchanged (as `[0] IMPLICIT`, the same bytes with
the first byte `0x31` replaced by `0xA0`), and `signature` as the signature value. Before you
write the file, check that the certificate is the one you expect, that the attributes hold your
digest, and that the signature verifies over `signedAttributes`. `seal()` and `countersign()`
in `sign-pdf` do all of this for you.

Every error is `{ "error": "<code>", "message": "<plain sentence>" }`.
`GET https://sign.codevibe.in/api/v1/seal/certificates` needs no key and returns the current
seal certificate and the earlier ones, so a verifier can trust files sealed before a change.

## What Codevibe keeps

One line per seal: the document digest, the attributes the service signed, the account and key
that asked, the organisation it was sealed for and the time. That line is what the verify page
shows, and only to someone who uploads the sealed file itself: a digest alone is never answered
with who it was sealed for. Nothing about the document is kept, because nothing about it is
sent.
