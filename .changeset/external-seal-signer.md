---
'@codevibe_technology/sign-server': minor
'@codevibe_technology/sign-pdf': minor
---

The server can seal with a key it does not hold. `sealer` takes
`{ signer, certificates }` in place of `{ p12, passphrase }`: `signer` is a `SealProvider`
from `sign-pdf`, for a key on a hardware token, in a key service or on another server, and
`certificates` is its certificate chain as PEM or DER. The server builds the signature and
sends the signer only the signed attributes, a few hundred bytes, so the document stays on
the server and the key never comes to it. Give exactly one of the two forms; a key file works
as before.

- The chain is checked at start-up like a key file's, and sealed files are verified against
  its first certificate. `sealer.trust` works as before.
- When the signer throws, the seal job fails and is retried and no file is stored. A failure
  that is not a `SignError` means the signer could not be reached (`SEAL_FAILED` with
  `details.reason` `signer_unavailable`): such a job is never dropped, it is tried again at
  least once an hour until the signer answers.
- `seal()` and `countersign()` check the signature a signer returns against the seal
  certificate before writing it, and refuse one made with another key (`details.reason`
  `signature_mismatch`).
- `sealCertificate()` in `sign-pdf` also takes `{ certificates }`, for a key that is not in a
  file.
- `p12Signer()` in `sign-pdf` also has `signDigest(sha256)`, which signs a 32-byte SHA-256
  digest computed elsewhere. It is what a server that holds the key needs to sign for another
  one that sends only the digest.
- For a custom `PdfEngine`: `SealOptions` now carries either `p12` and `passphrase` or
  `signer`, and `sealCertificate` may get `{ certificates }`. Engines used only with a key
  file need no change at run time.
