# @codevibe_technology/sign-client

## 0.5.1

No changes in this release.

## 0.5.0

### Minor Changes

- 7f525c8: **Breaking, before 1.0:** the Codevibe seal service no longer signs a digest the caller picks,
  and a seal is always in the name of the verified account. A server that seals through the
  service needs this release; the service refuses the old request.
  
  - The request to `POST /v1/seal/sign` carries `documentDigest`, the SHA-256 of the document
    bytes the seal covers, in place of `digest`. The service builds the CMS signed attributes
    itself (content type, that digest, its own signing time, its certificate), signs them and
    returns them as `signedAttributes` beside `signature`. It never signs bytes a caller built.
  - `SealProvider` in `sign-pdf` has an optional `signDocumentDigest(sha256)` for such a signer.
    `seal()` and `countersign()` use it when it is there, refuse returned attributes that are
    not exactly a seal's attributes for the document and the certificate (`details.reason`
    `signed_attributes_mismatch`), and embed them unchanged. `codevibeSealSigner` works this way;
    its `sign()` now always refuses.
  - `p12Signer().signDigest(sha256)` is removed. `p12Signer().sealDocumentDigest(sha256,
  { signingTime })` takes its place: it builds and signs the attributes of a seal over a
    document digest and returns `{ signedAttributes, signature }`.
  - A seal is for the verified organisation of the account. `sealedFor` may repeat that name or
    be left out; any other name is refused with `400 bad_request`, and so are control and
    invisible format characters. `serviceSeal.sealedFor` in a verify answer is always the
    verified name of the account, never text a caller sent.
  - `seal()` and `countersign()` check the attributes a signer returns more closely: they must
    be, byte for byte, the DER this library would build (universal tags, DER set order,
    `YYMMDDHHMMSSZ` signing time), and the signing time must be within ten minutes of the
    local clock. Keep the clock of a server that seals through the service in sync.
  - `POST /v1/verify` and `GET /v1/verify/{sha256}` answer a new field `origin`: `envelope`
    when the server holds the envelope the file was sealed for, `service` when the seal was
    made through its seal service for another server, `unknown` otherwise. `valid` alone means
    the seal is intact and made with the server's certificate, not that the file is one of the
    server's documents. `PublicVerification` in `sign-server` and `sign-client` carries it.
  - `GET /v1/verify/{sha256}` never answers `serviceSeal` for a file the server does not hold;
    only `POST /v1/verify`, where the file is uploaded, does. Unknown hashes on the GET route are
    limited further: `limits.verifyUnknownPer10Minutes` (default 10) per address and
    `limits.verifyUnknownSharedPer10Minutes` (default 60) for callers with no known address.
  - `sealLog` is asked with the SHA-256 of the signed attributes of an uploaded file, as before,
    and never with a hash from the URL.
  - `codevibeSealer` takes `previousCertificates`, and the standalone server
    `CODEVIBE_SEAL_PREVIOUS_CERTIFICATES_BASE64`, so files sealed with an earlier certificate of
    the service still verify when the current one is pinned.
  - `reissueSealCertificate({ p12, passphrase })` in `sign-pdf` issues a new self-signed
    certificate for the same key with a seal-only profile: `CA:FALSE`, key usage
    `digitalSignature` and `nonRepudiation`, extended key usage `documentSigning`.

## 0.4.0

### Minor Changes

- 3f2105f: A self-hosted server can seal through the Codevibe seal service, with no certificate of its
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
- 5e65474: Webhooks can be shaped, branded and sent apart from the request. New `webhookFormat` option:
  `recipientFields` limits the recipient details in each body (for example no email addresses),
  `body` shapes the body before it is signed, and `name`, `signatureHeader`, `deliveryHeader` and
  `userAgent` replace the Codevibe Sign defaults. New `webhookEffects` option sends webhooks in the
  background, or leaves them for `tick()`, even when other effects are awaited. Events about one
  recipient (viewed, signed, declined and the like) name them in `data.recipient`. Delivery reports
  carry `envelopeId` and `recipientId`, and `redeliverWebhook` can build the body again from them
  instead of a stored body. `verifyWebhook` in both packages also takes all the request headers
  and `options.header` for a renamed signature header. Without the new options, deliveries are
  sent as before.

## 0.3.0

No changes in this release.

## 0.2.1

### Patch Changes

- 3e92030: The README shows the demo video and GIF on npm: a YouTube thumbnail that links to the
  3-minute demo, and the 30-second demo GIF loaded from GitHub.

## 0.2.0

No changes in this release.

## 0.1.2

No changes in this release.

## 0.1.1

No changes in this release.

## 0.1.0

### Minor Changes

- abcdbba: Public verification of sealed PDFs: `POST /v1/verify` (upload) and `GET /v1/verify/{sha256}`
  say whether a file is exactly what the server sealed, which check failed, and for a valid
  file the envelope, signers and audit chain head its certificate page prints. No API key;
  limited per client address (`limits.verifyPer10Minutes`), in size and in files checked at
  once. `server.verifyPdf(bytes)` gives the same answer in process. The client gains
  `verify.pdf`, `verify.sha256` and `createVerifyClient` for callers without a key.
- abcdbba: Templates in the HTTP API: `GET`, `POST`, `PATCH` and `DELETE /v1/templates`, and
  `POST /v1/templates/{templateId}/envelopes` to make an envelope by naming a person for each
  role, with `prefill` for text fields. Templates belong to the workspace of the API key and
  live in the store (`sign_templates`, migration `0004_templates_and_sealed_lookup`); pass
  `templateStore` to keep them elsewhere. The client gains `templates.list`, `create`, `get`,
  `update`, `delete` and `createEnvelope`.
- 3ddda61: The eight packages now share one version number and are released together, starting at 0.1.0.
  Releases are published from GitHub Actions through npm trusted publishing, so each one carries
  a provenance statement. The README shown on npm tags its links to the docs with the npm source.
- f6e8c50: **Breaking, before 1.0:** envelope and document JSON from the HTTP API no longer carries
  `fileKey`, the path the server's file store keeps each original under. It was never an input
  and gave callers nothing they could use; download a document through
  `GET /v1/envelopes/:id/documents/:docId`. The OpenAPI document, the Postman collection and the
  client's `Envelope` and `Document` types follow. Webhook payloads never had it. The server
  exports `ApiEnvelope` and `ApiDocument` for the shape it answers with; core's own `Document`
  type, used in-process, still has `fileKey`.
- 349e312: Node 22 is the minimum (`engines.node` is `>=22`). Node 20 has reached end of life and is no
  longer tested; CI runs on Node 22 and 24.
- f6e8c50: Server: new `workspaceTimeZone(workspaceId)` option. It names a workspace's own IANA time zone
  for the dates printed on its signed documents and the local time on the certificate page;
  `timeZone` stays the default for workspaces that return null. The signer view
  (`GET /v1/sign/:token`) has a new `timeZone` field, the zone the signing date will be printed
  in. Invitation and reminder emails give the expiry as a date and time with the zone named
  (`30 Nov 2026, 23:59 GMT+5:30`) instead of a UTC date; templates receive `timeZone` in their
  context, and `formatMailDate` is exported for custom templates.
  
  Client: `SigningSession` has the new `timeZone` field.
  
  Core: `currentRecipients` and `isActive` accept any object with the envelope fields they
  read.

### Patch Changes

- 349e312: CommonJS projects get correct types. Every entry point's `exports` now names a declaration
  file per format (`.d.ts` for `import`, `.d.cts` for `require`), so `require('codevibe-sign')`
  and the scoped packages type-check under `moduleResolution: node16` instead of being read as
  ES modules. `./package.json` is exported from every package.
- 01a8a00: READMEs and notices say which licence each package carries: `npm i codevibe-sign` only ever
  installs Apache-2.0 code, and `@codevibe_technology/sign-server` is AGPL-3.0-only with its own
  `start` command. The `sign-aadhaar` README says clearly that it is a standalone library, not
  yet wired into the server. The server README links to the licensing page by its full address,
  so the link works on npm.
- f4f7ad1: Refuse PDFs that already carry digital signatures instead of silently removing them.
  
  - Core: new error code `PDF_ALREADY_SIGNED`.
  - PDF: `inspectPdf` throws `PDF_ALREADY_SIGNED` (with `details.signatureCount`) for a file with
    signed `/Sig` fields, with the message "This PDF already carries digital signatures. Signing
    it again here would remove them. Upload the unsigned original." (`ALREADY_SIGNED_MESSAGE`).
    `seal` refuses such a file too (`details.step: 'seal'`), since it rewrites the whole file.
  - Server: envelope uploads and document replacements answer 422 `PDF_ALREADY_SIGNED`; the
    OpenAPI document lists the code.
  - Client: `SignApiError.code` can be `PDF_ALREADY_SIGNED`.
  - CLI: `codevibe-sign inspect` reports an already signed file as not usable (`problem:
  already_signed`, exit code 1).
- 5a1cdd0: The README banners are redrawn in one style with each package's current description, the
  badges use the brand navy, and the `sign-aadhaar` README shows how Aadhaar eSign works in the app.
- 51a4887: Server: until a recipient who signs with a one-time code has entered it, `GET /v1/sign/:token`
  returns no message, documents, fields or values and masks the email address; read it again
  after `otp/verify`. New `timeZone` option (`TIME_ZONE` for the standalone server) for the dates
  printed on signed documents and the local time on the certificate page. Downloads keep
  document names in other scripts through `filename*`. IPv4-translated addresses are refused as
  webhook targets. Updates hono and @hono/node-server for security advisories.
  
  React: the page scroll area of the signing view and the field placer can be reached and
  scrolled from the keyboard.
  
  Client: `SigningSession` documents that `documents`, `fields` and `values` are empty until the
  one-time code has been checked; call `session()` again after `verifyOtp`.
- 260ba1c: PDF:
  
  - Add `verify(bytes, { trust, limits? })`: valid only when the file has exactly one signature,
    it is intact, covers every byte, and was made with a trusted certificate (fingerprint,
    certificate or a root it chains to). `verifySeal` stays as the low-level check.
  - `verifySeal` locates the signature through the form's `/Sig` field instead of the first
    `/ByteRange` text in the file.
  - `inspectPdf` and `verify` read files in a worker thread under limits (500 pages, 100 000
    objects, depth 64, 50 MB decoded streams, 10 s), all configurable; `checkParseLimits` and
    `DEFAULT_PARSE_LIMITS` are exported.
  - `renderFields` draws on a fresh copy of the pages without scripts, actions, embedded files,
    XFA or other active content, with forms flattened; `sanitizePdf` does that alone.
    Signature images are re-encoded under limits before they are embedded.
  - `seal` refuses RSA keys under 2048 bits and certificates signed with SHA-1 or MD5 unless
    `allowWeakKey` is set, and certificates not yet valid. `sealCertificate` returns the
    operator certificate and its fingerprint with the same checks.
  
  Server:
  
  - Signing links open `GET /sign/:token`, which stores the token in an HttpOnly,
    SameSite=Strict cookie and redirects to `signingPageUrl`; pages use `/v1/sign/link/...`.
    Opening a link never changes state.
  - Malformed tokens are refused before hashing, rate-limit keys or lookups.
  - OTP: at most `limits.otpCodesPerRecipient` (10) codes per recipient per envelope; checks are
    saved with a compare-and-set so parallel guesses all count. Migration `0002_otp_issuance`.
    `ServerStore` gains `issueOtp` and `updateOtp` in place of `putOtp`, and `commit` needs an
    expected version.
  - Client IPs behind proxies come from the right of `X-Forwarded-For` (`trustedProxyHops`,
    default 1).
  - API keys are kept as SHA-256 hashes; `{ id, sha256 }` entries are accepted.
  - Webhook URLs must be https on a public host; each delivery checks the resolved addresses and
    connects to the checked one, without redirects and with a 64 KB response cap.
    `webhookSecurity` has `allowHosts`, `allowInsecure` (development only) and `lookup`.
  - Every log line is redacted; `accessLog: true` adds one line per request.
  - The seal key is checked at start-up (`sealer.allowWeakKey` for development), sealed files
    are verified before they are stored, and
    `GET /v1/envelopes/:id/documents/:docId/verification` reports `verify()` for a document.
  - Audit chains are checked with the envelope id; draft updates retry once on a version
    conflict.
  
  Core: export `isSigningTokenShape`.
  
  Client: document `token: 'link'` for pages opened through the server's link redirect.
- ce8677b: Mail messages can carry a `fromName` and `replyTo`, and `smtpMailer` sends them while
  keeping its own address. The new `workspaceMail` option gives each workspace its own
  templates and sender details. A signing link that no longer works redirects with `?state=`
  saying why, the signer view names its `workspaceId`, and a successful submit hands back a
  receipt for `GET /v1/sign/receipt`, from which the signer can download the sealed copy.
- 0074faf: Envelopes now belong to a workspace. API keys take an optional `workspaceId`, the new
  `authenticate` and `webhookTargets` options resolve callers and webhooks per workspace,
  `GET /v1/envelopes` lists the caller's envelopes and `basePath` mounts the server under a
  prefix. Existing single-tenant setups keep working; migration `0003_workspaces` adds the
  column. The client knows the new `FORBIDDEN` error code.
