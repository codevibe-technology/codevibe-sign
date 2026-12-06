# Changelog

The highlights of each Codevibe Sign release, for the whole project. The eight packages share one
version number and are released together. Each package also keeps its own `CHANGELOG.md`, written
by [Changesets](https://github.com/changesets/changesets) at release time, with every change in
full; GitHub releases carry the same notes. You can read this page on the
[docs changelog](https://sign.codevibe.in/docs/changelog?utm_source=github&utm_medium=changelog&utm_campaign=codevibe-sign) too.

Releases follow [semantic versioning](https://semver.org/). Before 1.0, a breaking change bumps
the minor version and says so in its first line.

<!-- #region releases -->

## Unreleased

Breaking for servers that seal through the Codevibe seal service: they need this release. The
service was not yet open to customers, so nobody else is affected.

### Security: the Codevibe seal service

- A seal is always in the name of the verified organisation of the account, and the verify
  page names only that: "Sealed by Codevibe for Acme Ltd on 5 Dec 2026". A request that names
  anybody else in `sealedFor` is refused, and so are invisible format characters in a name.
- Only the owner of an account can create an API key with the seal scope, and such keys are
  revoked when a workspace is transferred to another account. The new owner is told how many
  were revoked. On upgrade, seal keys that somebody other than the account owner created are
  revoked once, with an entry in the audit log each (`api_key.seal_revoked`); the owner
  creates new ones under **Settings, API keys**.
- Names that are printed for others (organisation, contact person, the customer a platform
  seals for) are stored in one form (NFKC) and checked by one rule: written as on the GST or
  company registration, in English or an Indian language. Letters of any other alphabet are
  refused anywhere in the name, because whole words in Cyrillic, Greek and others read as
  English ones. Also refused: invisible and control characters, private-use and unassigned
  code points, stray variation selectors and more than four combining marks in a row.
  A word may not mix English letters with characters of an Indian script or Arabic, such as
  a Devanagari zero in place of an o; an English word beside a word in an Indian script is
  fine. Santali (Ol Chiki) and Manipuri (Meetei Mayek) are among the scripts taken.
  Zero-width joiners stay allowed where Indian scripts write with them (after a virama, in
  the ra forms) and the non-joiner between Urdu letters. The refusal names the character.
  `seal-admin list` prints one field to a line, strips control characters, shows joiners as
  `<ZWJ>` and `<ZWNJ>`, and spells out words with letters that are not plain English ones.
  The verify page shows the account's verified name when a name logged earlier fails the
  rule.
- `POST /v1/verify` and `GET /v1/verify/{sha256}` answer `origin`: `envelope`, `service` or
  `unknown`. `valid` means the seal is intact and made with the server's certificate; only
  `origin: envelope` means the file is one of the server's own documents.
- A server that seals through the service checks the answer more closely: the signed
  attributes must be exactly the DER of a seal, and their signing time within ten minutes of
  the server's own clock.
- The service no longer signs a digest the caller picks. A request carries `documentDigest`,
  the SHA-256 of the document bytes; the service builds the signed attributes of the seal
  itself, with its own signing time, signs them and returns them as `signedAttributes`. The
  seal key cannot be made to sign anything else. `SealProvider` in `sign-pdf` has an optional
  `signDocumentDigest` for this, and `p12Signer().signDigest` is replaced by
  `sealDocumentDigest`.
- The verify page says "Sealed by Codevibe for ... on ..." for a file sealed through the
  service, with the date of the seal log, and nothing more. "Exactly the document sealed by
  Codevibe Sign on this site" is said only of a file with an envelope on record.
- `GET /v1/verify/{sha256}` no longer says who a hash was sealed for; that is told only to
  someone who uploads the file. Unknown hashes on that route are limited to ten per address in
  ten minutes (`limits.verifyUnknownPer10Minutes`).

### Self-hosting

- `ops/seal-reissue.mjs` issues a new certificate for the seal key an install already has,
  for document signing only (`CA:FALSE`, `digitalSignature` and `nonRepudiation`,
  `documentSigning`). It writes the new file next to the old one, prints the fingerprint and
  changes nothing else. The old certificate stays trusted through
  `SEAL_PREVIOUS_CERTIFICATES_PATH`, so files already sealed stay valid: the command writes
  the full list of previous certificates, with every entry the install already has. See
  "Reissue the seal certificate" in `deploy/README.md`.
- `deploy/README.md` says why `TRUST_PROXY` must stay on for the rate limits per address, and
  what changes when a CDN is put in front.
- A server that pins the service's certificate can also pin the earlier ones:
  `previousCertificates` in `codevibeSealer`, or `CODEVIBE_SEAL_PREVIOUS_CERTIFICATES_BASE64`.

### Dependencies

- Dependencies move to their latest patch and minor releases, which clears the one open audit
  advisory (minimatch, used only by the linter). `sign-pdf` now uses `@signpdf/signpdf` and
  `@signpdf/utils` 4.1, and `sign-server` uses nodemailer 10.6.3. Both packages already require
  Node 22, so nothing changes in how you call them. The web app moves to Next.js 16.5.

## 0.4.0 (6 December 2026)

### For products that embed the server

- Webhooks fit your product: `webhookFormat` limits the recipient details in each body (for
  example no email addresses), shapes the body with your own function before it is signed, and
  renames the signature and delivery headers, the user agent and the name in the test event.
  `webhookEffects: 'background'` sends webhooks after the response even when other effects are
  awaited, so a slow receiver never holds a signer's request; `'queue'` leaves them for
  `tick()`. Events about one recipient, such as a signature or a decline, name them in
  `data.recipient`. Delivery reports carry `envelopeId` and `recipientId`, and
  `redeliverWebhook` can build the body again from them, so a delivery log need not keep
  bodies. `verifyWebhook` takes all the request headers and the renamed header's name. Without
  the new options, deliveries are sent as before.
- The server can seal with a key it does not hold. `sealer` takes `{ signer, certificates }` in
  place of `{ p12, passphrase }`, where `signer` is a `SealProvider` from `sign-pdf`: a key on
  a hardware token, in a key service, or on another server that signs for this one. Only the
  signed attributes of the signature, a few hundred bytes, go to the signer; the document
  stays on the server. While the signer cannot be reached nothing is stored and the seal job
  is tried again, at least once an hour, until it answers. A signature made with another key
  is refused before it is written. A key file works as before.
- A self-hosted server can seal through the Codevibe seal service, with no certificate of its
  own: `codevibeSealer({ apiKey })` in `sign-server`, or `CODEVIBE_SEAL_API_KEY` for the
  standalone server and the Docker image. Documents never leave the server and the seal key
  never leaves Codevibe. The service runs on sign.codevibe.in for accounts whose business
  verification is approved.

## 0.3.0 (3 December 2026)

### For products that embed the server

- The signing certificate and the audit trail can carry your own brand instead of the Codevibe
  Sign logo: `brand: { name, logo? }` in `sign-pdf`, with the logo as vector paths or a PNG,
  and `certificateBrand(workspaceId)` in `sign-server`. Without one, every page is drawn exactly
  as before.
- A server that Leegality's webhooks cannot reach can poll instead. Set
  `esign.pollIntervalMs` (30 seconds or more) and `tick()` asks the provider about each open
  Aadhaar eSign request, so a signature, a decline or a failed check shows within minutes; a
  decline is recorded as a decline, not as an expired request a day later. It uses the new
  optional `fetchStatus` on `EsignProvider`, which the Leegality provider implements. Polling
  is off by default. Migration `0007_esign_poll` adds one column for it.
- The server passes the workspace to your store where it knows it: `load` and `listEvents`
  take an optional `{ workspaceId }`, and `commit` carries `options.workspaceId` on every
  save. The built-in stores ignore it.

## 0.2.1 (3 December 2026)

### Packages

- Each package README on npm now shows the demo: a YouTube thumbnail that links to the
  3-minute video, and the 30-second demo GIF.

### Self-hosting

- `deploy/set-secret.sh` refuses a badly pasted value and writes nothing: an empty value, more
  than one line, a space or tab at the start or end, a control character, or a value wrapped in
  quotes. A space or quote inside the value, or a known setting without its usual shape (Google
  and Razorpay keys, URLs, the 32-character secrets, switches and numbers), now needs a `y` at
  the prompt, or `--yes` without a terminal. Messages never show the value.
- `deploy/restart.sh` no longer takes the site down over a bad `.env`. Before it replaces the
  running container, it checks that docker compose can read `.env` and runs the app's settings
  check (`ops/env-check.mjs`, new in the image) in a throwaway container; a wrong setting is
  named and nothing is restarted. If the new container still does not become healthy, it saves
  the failed file as `.env.rejected-` plus the time, puts back the newest `.env.bak-` backup,
  starts the app with it and says `ROLLED BACK`. `--no-rollback` turns that off.

## 0.2.0 (1 December 2026)

Breaking for 0.2.0: the server and the web app move from AGPL-3.0 to the Elastic License 2.0.

### Licence

- `@codevibe_technology/sign-server`, the server image (`apps/server`) and the web app
  (`apps/web`) are now source-available under the Elastic License 2.0 (SPDX `Elastic-2.0`),
  licensed by Codevibe Technology. You can still use, copy, change and self-host them for free,
  including for your own business. You may not provide them to third parties as a hosted or
  managed service, get around any licence key functionality, or remove the licensing and
  copyright notices. A commercial licence is available from hello@codevibe.in.
- Versions up to and including 0.1.2 were published under AGPL-3.0-only and stay under that
  licence for anyone who received them. The Elastic License 2.0 applies from 0.2.0 on.
- The libraries (`codevibe-sign`, `sign-core`, `sign-pdf`, `sign-client`, `sign-react`,
  `sign-templates` and `sign-aadhaar`) stay open source under Apache-2.0, and a test now checks
  that `npm i codevibe-sign` installs only Apache-2.0 code from Codevibe and only permissively
  licensed packages overall.
- LICENSING.md, the READMEs, the docs, the website and the README images describe the new
  licences.

### In the web app

- Google sign-in follows Google's current button design, shows "Continue as" with the person's name when
  Google's script loads, and offers Google One Tap on the sign-in page. One Tap and the
  personalised button send a Google ID token that the server checks (signature, audience,
  issuer, expiry) before signing in, with the same account rules as the Google redirect flow.
  Installs without Google keys load nothing from Google. Self-hosters with Google sign-in
  should add `https://<SIGN_HOST>` under Authorized JavaScript origins in their OAuth client.
- When Google sign-in fails or is cancelled, the sign-in page now says Google sign-in did not
  finish, under the Google button. It used to say the sign-in link had expired.

### Docs

- The docs changelog page shows the release notes for every version, taken from this file, so
  it no longer falls behind.

## 0.1.2 (30 November 2026)

### Website and docs

- Every docs page has a title and description written for what people search for, such as
  Aadhaar eSign with Leegality, verifying a signed PDF, the section 63 BSA certificate and the
  e-signature REST API. The API reference pages no longer share titles with the concept pages.
- Every docs page carries breadcrumb structured data, and every page but the docs home a
  TechArticle; the docs home describes the project as source code on GitHub.
- The home, verify, install help, terms and privacy pages have clearer titles and
  descriptions.
- `/llms.txt` sums up Codevibe Sign for AI assistants, with links to the main docs.
- `/pricing` goes to the plans and pricing guide.
- The email log page's description no longer breaks its HTML tag with a double quote.

### Platform

- The release workflow uses `changesets/action` v2, the version built for Changesets 3, with its
  renamed settings; CI and releases set up pnpm with `pnpm/action-setup` v6.
- Each release publishes multi-platform Docker images (`linux/amd64`, `linux/arm64`) to GitHub
  Container Registry, `ghcr.io/codevibe-technology/codevibe-sign` and
  `ghcr.io/codevibe-technology/codevibe-sign-server`, with a signed build provenance attestation.
- `deploy/compose.yml` runs the published image of the release in `SIGN_IMAGE_TAG` (`latest`
  when unset). `docker compose build web` still builds it from source under the same name.
- The self-hosting docs show how to pull the images and check them with
  `gh attestation verify`.
- Minor and patch dependency updates: Hono 4.13.23, `@hono/node-server` 2.1.11, Nodemailer
  10.6.2 and node-forge 1.4.4 in the packages; Next.js 16.4.6, Better Auth 1.7.29 and Kysely
  0.29.9 in the web app; and newer ESLint, Prettier, Vite, Vitest and Playwright for development.
  Major version updates come separately.
- Prettier 3.10 lays out a few long CSS values and calls differently; the code is unchanged.

### Tests

- Test certificates start on a fixed past date, so tests that sign at a fixed time keep passing
  as the calendar moves on.
- The check that no Aadhaar number reaches the audit events ignores long hashes and ids, which
  could hold twelve digits in a row by chance.

### Docs

- The README links the 3-minute launch video on YouTube under the demo, with its thumbnail.

## 0.1.1 (24 November 2026)

### Aadhaar eSign

- **Choose where the Aadhaar signature appears.** The sender can place one Aadhaar seal box for
  an Aadhaar eSign signer. It only sets the position: the request then goes through Leegality's
  2.1 API with that box as coordinates, using the same Auth Token, so no new Leegality set-up is
  needed. Without a box the request and its workflow are unchanged. Coordinate units and origin
  are settings, checked with one calibration signing.

### In the web app

- **Idle sign-out and a daily sign-in in the web app.** App sessions end after 30 minutes
  without activity in any open tab (`SESSION_IDLE_MINUTES`, `0` turns it off), with a warning
  two minutes before, and at most 12 hours after signing in (`SESSION_MAX_HOURS`). The server
  enforces both, so a copied cookie stops working too. After an idle sign-out, signing in
  returns to the same page; a draft being sent is saved first. Signers on the signing page are
  not affected. Everyone signs in once more after upgrading.
- **A password for every workspace member.** Someone who signs in only by emailed link sets a
  password when they create their first workspace or accept an invitation. New passwords are
  typed twice and show a strength meter. Sign-in links keep working.
- **Sign out of all devices** in Settings, Personal, Security.

### Platform

- Releases publish through npm trusted publishing only; the npm token is gone. Each release
  gets a project release `vX.Y.Z` from this changelog, and each package its tag and release
  from its own CHANGELOG.

## 0.1.0 (24 November 2026), the first public release

### What ships

- **`codevibe-sign`** (Apache-2.0): the API client, PDF tools, core rules and React components
  behind one install with subpath imports, and a command line: `verify`, `inspect`, `keygen`,
  `hash` and `api-key`. It contains no AGPL code and does not depend on the server.
- **`@codevibe_technology/sign-server`** (AGPL-3.0-only): the HTTP API and runtime, with its own
  `codevibe-sign-server` command (`start` and `start --memory`), the Docker image and the
  `deploy/` set-up for the whole web app.
- **The libraries** `sign-core`, `sign-pdf`, `sign-client`, `sign-react`, `sign-templates` and
  `sign-aadhaar` (Apache-2.0). The server and the web app use `sign-aadhaar` for Aadhaar eSign
  through Leegality.
- **Workspaces** in the server: envelopes, API keys and webhooks belong to a workspace, each
  with its own mail templates, sender details and time zone for signed documents.
- **Webhooks** with a delivery log, test deliveries and redelivery.

### Aadhaar eSign

- A sender can ask one signer, who signs last, to sign with Aadhaar eSign through Leegality.
  The signer confirms with an Aadhaar OTP; the provider's signed file is kept byte for byte,
  the seal is added after it, and the signing certificate is a separate sealed PDF.
- On sign.codevibe.in each completed eSign is paid with prepaid credits, and an eSign that is
  not completed costs nothing. On Cloud you can connect your own Leegality account instead;
  self-hosted installs use their own account.

### Plans

- Plans belong to the account. Free has one workspace; Cloud has as many as you need under one
  subscription. Limits on members, templates and API requests count across your workspaces.
- Cloud is Rs 999 a month, or Rs 9,990 for a year, plus GST, with 25 members included and
  Rs 99 a month for each member beyond them. Each term is paid up front with a GST tax invoice;
  nothing is charged automatically.
- Self-hosting stays free and unlimited. Installation help is Rs 1,999 plus GST.

### In the API

- **Templates:** `GET`, `POST`, `PATCH` and `DELETE /v1/templates`, and
  `POST /v1/templates/{templateId}/envelopes` to send from a template with a person for each role.
- **Public verification:** `POST /v1/verify` and `GET /v1/verify/{sha256}` check a sealed PDF with
  no API key, limited per client address.
- **Versioning:** every `/v1` answer carries `Codevibe-Api-Version: 1`; deprecations will come
  with `Deprecation` and `Sunset` headers at least six months apart.

### In the web app

- Workspace addresses you choose at sign-up and can change; old links redirect.
- A time zone per workspace for the dates on signed documents and in emails.
- Sign-in by password or by email link, and people are called by their name.
- A public record page for each completed envelope, reached from the QR code on the certificate
  or the verify page, and switchable off per envelope or per workspace.
- A warning when a signature or initials field covers page text.
- Guided signing: one button reads Start, then Next, and Finish when nothing is left, with a
  progress bar; a signature saved on an earlier visit is reused.
- In the field placer a field starts on "This page only"; "Show on pages" puts it on all pages
  or specific pages.
- Light theme by default in the app and the docs.
- Uploading a PDF that already carries digital signatures is refused with a message to upload
  the unsigned original, since signing it again here would remove them.

### Stronger evidence

- Seals can carry an RFC 3161 timestamp (PAdES B-T) through `SEAL_TSA_URL`.
- The seal is a certification signature (DocMDP P=1, no changes allowed) when it is the first
  signature in the file.
- Seal certificates issued by a private root or a CA are supported; weak keys (RSA under 2048
  bits) and SHA-1 or MD5 certificates are refused.
- `verify(bytes, { trust })` passes only a file with exactly one intact signature that covers
  every byte and was made with a certificate you trust.
- Each drawn signature is captioned with the signer's name and signing time.
- Names, titles and field text in Devanagari, Bengali, Gurmukhi, Gujarati, Odia, Tamil,
  Telugu, Kannada, Malayalam and Arabic (including Urdu) are shaped and drawn with bundled
  Noto Sans fonts (SIL Open Font License), and typed signatures fall back to faces for these
  scripts.
- The signing certificate is one compact page: document, envelope, sender, each signer with
  masked contact, method and time, the fingerprint, and a QR code to the record page with
  "Signing certificate provided by:" and the logo under it. The QR code is also a link in PDF
  readers; IP addresses, the record address and the event list are not printed in the file.

### Safer by default

- **Breaking, before 1.0:** a recipient with an email address signs with a six-digit email code
  unless you choose `email_link`, so a forwarded link alone is no longer enough to sign.
- PDFs that already carry digital signatures are refused instead of having those signatures
  silently removed.
- Until a recipient has entered their code, the signing session shows no documents, fields or
  values, and the email address is masked.
- Limits on one-time codes per recipient, API keys stored as SHA-256 hashes, webhook targets
  limited to public HTTPS hosts, uploads parsed in a worker under limits, and every log line
  redacted.
- **Breaking, before 1.0:** envelope and document JSON no longer carries the internal `fileKey`.

### Platform

- Node 22 or later. Node 20 has reached end of life; CI runs on Node 22 and 24.
- CI can also be started by hand from the Actions tab, to check `main` without a new commit.
- CommonJS projects get correct types (`.d.cts` for `require`).
- Releases are published from GitHub Actions through npm trusted publishing, so each one carries
  a provenance statement.
- Contributors sign a contributor licence agreement (individual or corporate), checked on every
  pull request.
- The README, package and docs images are rendered from HTML in `.github/assets/src` with
  `pnpm assets:build`, from screenshots of the app with sample data.
- The README shows the current app: a new banner and demo, the plans, Aadhaar eSign, and the
  verify page with the published seal certificate. The package banners share one style.
- The home page share card uses the hero's headline and claims in Space Grotesk and Inter, with
  the current dashboard.
- The docs share card is redrawn in the light style of the site.

<!-- #endregion releases -->

---

<p align="center">
  Built and maintained by <a href="https://codevibe.in?utm_source=github&utm_medium=changelog&utm_campaign=codevibe-sign&utm_content=built-by"><b>Codevibe</b></a>, a software development agency in Gurugram, India ·
  <a href="https://sign.codevibe.in?utm_source=github&utm_medium=changelog&utm_campaign=codevibe-sign&utm_content=footer">sign.codevibe.in</a>
</p>
