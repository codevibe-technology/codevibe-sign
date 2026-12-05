---
title: 'PAdES PDF sealing and verification'
description: 'How the final PDF is produced, what its certificate page contains, what the PAdES seal proves about the document and how anyone can verify it.'
---

# Sealing and verification

When the last required action is done, the envelope is completed and a `seal` effect is
emitted. The server then produces one final file.

## Steps

1. **Draw** every field value onto the original pages.
2. **Append a certificate page**: the document title, envelope id, status and completion time,
   the sender, each recipient (name, masked email or phone, authentication used and the time
   they signed), the document's SHA-256, the audit chain head hash and a QR code that opens the
   record of the signing. IP addresses and browser details stay in the audit log.
3. **Seal** the file with a PAdES-B detached signature made with the operator's certificate.
4. **Record** the sealed file's hash in the audit log (`document.sealed`).

## What the seal proves

The seal is made with **your** certificate as the operator, not with the signer's. It proves
that the file has not changed since it was sealed. Any later edit, even one character, makes the
seal invalid in every check: the verify page, `verify()` and PDF readers that check signatures.

Who agreed, and when, is proven by the certificate page and the audit trail behind it.
For a signature tied to the signer's own identity under Indian law, use
[Aadhaar eSign](/guides/aadhaar-leegality).

### After an Aadhaar eSign

A file signed with Aadhaar eSign already carries the signer's own digital signature, and
nothing but another signature may be added to it. So the server does not draw on that file or
add a page to it. It adds the seal after the Aadhaar signature as an incremental update, which
leaves every signed byte in place, and issues the signing certificate as a separate sealed
PDF. Verification then reports both signatures. If the provider's file forbids further
signatures, it is kept exactly as it came and recognised by its SHA-256.

## Your sealing certificate

You need a certificate and private key as a PKCS#12 (`.p12`) file.

- For development, a self-signed certificate is fine.
- Any certificate proves the file is unchanged. To have PDF readers also name you as the
  sealer on their own, use a document-signing certificate from a certificate authority; see
  [How the seal works in PDF readers](/guides/seal-in-pdf-readers).
- Treat the key like a password. Anyone who has it can seal files in your name.

The key does not have to be on the server. With an external signer the server sends a few
hundred bytes to whatever holds the key (a hardware token, a key service, another server) and
gets the signature back; the document stays where it is. See
[A seal key held somewhere else](/api/server#a-seal-key-held-somewhere-else).

You can also seal without a certificate of your own: the Codevibe seal service seals for
verified organisations, and the public verify page then reads "Sealed by Codevibe for" your
organisation. See [Seal with the Codevibe seal service](/guides/codevibe-seal).

## Verifying a file

Anyone with the sealed PDF can check it without contacting your server:

- scan the QR code on the certificate page, or drop the file on the verify page; or
- call `verify()` from `@codevibe_technology/sign-pdf`, which checks the seal offline.

See [Verify a sealed PDF](/guides/verify-pdf).

## Next

[OTP and signing links](/concepts/otp-and-links)
