---
title: 'Start here: send, sign and verify PDFs'
description: 'New to Codevibe Sign? What it is, the three ways to run it (free cloud, paid cloud or self-hosted) and the order to read the docs in.'
---

# Start here

Codevibe Sign sends a PDF to the people who need to sign it, in the order you choose, and gives
everyone back one sealed PDF with a certificate page, plus its audit trail as a second PDF.
Anyone can check the seal.
It is source-available, with open-source libraries: use it on [sign.codevibe.in](https://sign.codevibe.in), run it on your own
server, or build it into your product.

## Pick how you use it

| You want to                                   | Use                                                                           |
| --------------------------------------------- | ----------------------------------------------------------------------------- |
| Send documents for signature without a server | The cloud at [sign.codevibe.in](https://sign.codevibe.in), Free or Cloud plan |
| Keep every document on your own server        | [Self-host with Docker](/getting-started/docker), free and without limits     |
| Send from your own product                    | The [HTTP API](/http-api), on the cloud or your own install                   |
| Use the signing rules inside a Node app       | The [packages](/getting-started)                                              |

The app is the same everywhere. The cloud adds plans and billing; a self-hosted install has
neither.

## Your first hour

Read these in order. Each page ends with a link to the next.

1. [Create your account and sign in](/app/account). No card, no password needed to start.
2. [Send a document](/app/send). Upload a PDF, add the signers, place their fields, preview
   what they see, send.
3. [Sign a document](/app/sign). What your signers see, so you can answer their questions.
4. [Verify a sealed PDF](/guides/verify-pdf). Check the finished file, or let anyone check it.
5. [Invite your team](/admin/team-and-roles). Give each person the role that fits them.

## Guided tours

The first time you open a new workspace, a short tour shows you around: the workspace
switcher, sending, envelopes, templates, verify, settings and the docs. The first time you
send a document, a second tour walks through each step of sending as you reach it. Skip
either one at any time with **Skip tour**, **Close** or the Escape key; they do not come back
on their own, on any device.

To see one again, open your account menu (the round button at the bottom of the sidebar) and
pick **Replay the workspace tour** or **Replay the sending tour**. Both are also in
**Settings, Personal**, under **Guided tours**.

## Go further

- **Use the app:** [templates](/app/templates), [bulk send](/app/bulk-send),
  [fix an envelope after sending](/guides/fix-after-sending) and
  [fields across pages](/guides/field-tags).
- **Run a workspace:** [workspaces and addresses](/admin/workspaces),
  [brand](/admin/brand), [API keys and webhooks](/admin/api-keys-and-webhooks),
  [email log](/admin/email-log), [Aadhaar eSign](/admin/aadhaar-esign) and
  [transferring a workspace](/admin/transfer-workspace).
- **Billing and plans:** [plans and pricing](/guides/pricing),
  [credits and billing](/guides/credits-and-billing),
  [invoices and credit notes](/billing/invoices) and
  [installation help](/billing/install-help).
- **Developers:** the [HTTP API quickstart](/http-api/quickstart), the
  [API reference](/http-api/reference), [webhooks](/guides/webhooks) and the
  [concepts](/concepts/envelopes) behind them.
- **Self-host and operate:** [self-host with Docker](/getting-started/docker) and
  [operate an install](/self-host/operate).
- **Trust and legal:** [security](/security), [legal](/legal),
  [the seal in PDF readers](/guides/seal-in-pdf-readers) and
  [electronic evidence under section 63 BSA](/guides/section-63-certificate).

## Next

[Create your account and sign in](/app/account)
