---
'@codevibe_technology/sign-pdf': minor
'@codevibe_technology/sign-server': minor
---

The signing certificate and the audit trail can carry your own brand in place of the Codevibe
Sign logo: `brand: { name, logo? }` in `sign-pdf`, with the logo as vector paths or a PNG, and
the `certificateBrand(workspaceId)` option in `sign-server`. Without a brand every page is drawn
exactly as before.
