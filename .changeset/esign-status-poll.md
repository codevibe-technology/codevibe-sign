---
'@codevibe_technology/sign-aadhaar': minor
'@codevibe_technology/sign-server': minor
---

`EsignProvider` has an optional `fetchStatus(providerRef)` that answers `signed`, `declined`,
`failed`, `expired` or `pending`; the Leegality provider implements it for v3.x, 2.1 and v4
requests. With the new `esign.pollIntervalMs`, `tick()` in `sign-server` asks the provider about
open requests and settles them as a verified webhook would, so a server the provider cannot
reach sees a signature, a decline or a failure within minutes. Polling is off by default; the
built-in stores gain `claimPoll` and migration `0007_esign_poll` adds its column.
