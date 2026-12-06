---
'@codevibe_technology/sign-pdf': minor
'@codevibe_technology/sign-server': minor
'@codevibe_technology/sign-client': minor
---

**Breaking, before 1.0:** the Codevibe seal service no longer signs a digest the caller picks,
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
