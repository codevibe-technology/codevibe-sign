---
'@codevibe_technology/sign-server': minor
'@codevibe_technology/sign-client': minor
---

Webhooks can be shaped, branded and sent apart from the request. New `webhookFormat` option:
`recipientFields` limits the recipient details in each body (for example no email addresses),
`body` shapes the body before it is signed, and `name`, `signatureHeader`, `deliveryHeader` and
`userAgent` replace the Codevibe Sign defaults. New `webhookEffects` option sends webhooks in the
background, or leaves them for `tick()`, even when other effects are awaited. Events about one
recipient (viewed, signed, declined and the like) name them in `data.recipient`. Delivery reports
carry `envelopeId` and `recipientId`, and `redeliverWebhook` can build the body again from them
instead of a stored body. `verifyWebhook` in both packages also takes all the request headers
and `options.header` for a renamed signature header. Without the new options, deliveries are
sent as before.
