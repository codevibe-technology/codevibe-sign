---
title: 'Seal with the Codevibe seal service'
description: 'Seal documents on your own Codevibe Sign server with the Codevibe seal, without holding a certificate: what it is, how to get verified, and how to set it up.'
---

# Seal with the Codevibe seal service

A self-hosted Codevibe Sign server needs a certificate to seal completed documents. You can
bring your own, or let the Codevibe seal service seal for you: your server sends a short
digest to `sign.codevibe.in`, gets a signature back and builds the sealed PDF itself.

- **Your documents stay on your server.** Only a SHA-256 digest of a few hundred bytes of
  signature data is sent. No document, file name or signer detail leaves your server.
- **The seal key stays with Codevibe.** It is never sent anywhere.
- **Anyone can check the result.** A file sealed this way verifies on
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

## 4. Point your server at the service

With the Docker image or `npx @codevibe_technology/sign-server start`, set:

```sh
CODEVIBE_SEAL_API_KEY=cvs_...           # the key from step 3
CODEVIBE_SEAL_FOR=Acme Traders Pvt Ltd  # the name the verify page shows
```

and leave `SEAL_P12_BASE64` and `SEAL_P12_PASSPHRASE` unset. Setting both a certificate and a
seal service key is refused at start-up: a server seals with one or the other, never a mix.

In code:

```ts
import { codevibeSealer, createSignServer } from '@codevibe_technology/sign-server';

const sign = createSignServer({
  // ...
  sealer: await codevibeSealer({
    apiKey: process.env.CODEVIBE_SEAL_API_KEY!,
    sealedFor: 'Acme Traders Pvt Ltd',
  }),
});
```

| Variable                            | Required | Notes                                                                                                      |
| ----------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `CODEVIBE_SEAL_API_KEY`             | yes      | An API key with the seal scope. Never logged.                                                              |
| `CODEVIBE_SEAL_FOR`                 | no       | Who documents are sealed for, up to 200 characters. Without it the verify page shows your verified name.   |
| `CODEVIBE_SEAL_URL`                 | no       | The service address. Default `https://sign.codevibe.in/api`. Must be `https`.                              |
| `CODEVIBE_SEAL_CERTIFICATES_BASE64` | no       | The seal certificate as base64 PEM, to start without asking the service for it. Normally leave this unset. |

## When the service cannot be reached

Signing never waits for the seal. If the service is down, slow or refuses a request, the
envelope stays completed with its seal pending, and your server tries again on its own, at
least once an hour, until the seal is made. It never seals with another key in the meantime.

What a refusal means:

| Answer                 | What to do                                                                  |
| ---------------------- | --------------------------------------------------------------------------- |
| `401 unauthorized`     | The key is wrong or was revoked. Create a new one and restart.              |
| `402 payment_required` | No seal credits left. Buy a pack; pending seals go through on the next try. |
| `403 not_verified`     | The verification is not approved yet.                                       |
| `403 scope_missing`    | The key has no seal scope.                                                  |
| `403 suspended`        | Sealing is switched off for the account. Write to hello@codevibe.in.        |
| `429 rate_limited`     | Too many requests. Your server waits and tries again.                       |
| `503 seal_unavailable` | The service cannot seal right now. Your server tries again.                 |

The reason is written to your server's log with each failed try. The API key is never logged.

If Codevibe replaces its seal certificate, files sealed before stay valid. Restart your server
to pick up the new certificate; until then new seals stay pending.

## The API, if you build your own client

`POST https://sign.codevibe.in/api/v1/seal/sign` with `Authorization: Bearer <key>`:

```json
{
  "digest": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "algorithm": "RSASSA-PKCS1-v1_5-SHA256",
  "requestId": "0b0e4d5c-6f3a-4c1e-9a55-1f2e3d4c5b6a",
  "sealedFor": "Acme Traders Pvt Ltd"
}
```

`digest` is the SHA-256 of the signature's signed attributes, as 64 lowercase hexadecimal
characters. `requestId` is a UUID you choose, one per seal: sending the same request again
returns the same seal and is not charged again, and using the id for another digest is refused
with `409 replay`. The answer holds the signature and the certificate it was made with:

```json
{
  "requestId": "0b0e4d5c-6f3a-4c1e-9a55-1f2e3d4c5b6a",
  "sealId": "seal_...",
  "algorithm": "RSASSA-PKCS1-v1_5-SHA256",
  "signature": "base64...",
  "certificateChain": ["-----BEGIN CERTIFICATE-----..."],
  "certificateSha256": "...",
  "loggedAt": "2026-12-05T10:00:00.000Z"
}
```

Every error is `{ "error": "<code>", "message": "<plain sentence>" }`.
`GET https://sign.codevibe.in/api/v1/seal/certificates` needs no key and returns the current
seal certificate and the earlier ones, so a verifier can trust files sealed before a change.

## What Codevibe keeps

One line per seal: the digest, the account and key that asked, the name it was sealed for and
the time. That line is what the verify page shows. Nothing about the document is kept, because
nothing about it is sent.
