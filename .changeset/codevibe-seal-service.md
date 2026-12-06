---
'@codevibe_technology/sign-server': minor
'@codevibe_technology/sign-pdf': minor
'@codevibe_technology/sign-client': minor
---

A self-hosted server can seal through the Codevibe seal service, with no certificate of its
own. Needs the external signer of this release.

- `codevibeSealer({ apiKey, sealedFor })` in `sign-server` returns a sealer that sends one
  SHA-256 digest per seal to `sign.codevibe.in` and builds the sealed PDF locally. Documents
  never leave the server and the seal key never leaves Codevibe.
- The standalone server and the Docker image take `CODEVIBE_SEAL_API_KEY` (an API key with the
  seal scope, from an account whose business verification is approved), and optionally
  `CODEVIBE_SEAL_FOR`, `CODEVIBE_SEAL_URL` and `CODEVIBE_SEAL_CERTIFICATES_BASE64`. Setting it
  together with `SEAL_P12_BASE64` is refused at start-up. A server that seals with its own
  certificate is unchanged.
- When the service cannot be reached or refuses (no credits, not verified, rate limited), the
  seal stays pending and is retried; the server never seals with another key. The log line of a
  failed try now says why. The API key is never logged.
- `GET /v1/verify/{sha256}` and `POST /v1/verify` may carry `serviceSeal` (`sealId`,
  `sealedFor`, `sealedAt`) on a server that runs a seal service, and the verify page of
  sign.codevibe.in reads "Sealed by Codevibe for ... on ...". `createSignServer` takes `sealLog`
  for this.
- `verify()` in `sign-pdf` reports `signedDigest`, the SHA-256 the seal's signature was made
  over.
- `sign-server` also exports `standaloneSealer`, `fetchSealCertificates`, `sealRequestId` and
  the request and response types of the seal service.
