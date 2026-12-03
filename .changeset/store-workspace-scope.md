---
'@codevibe_technology/sign-server': minor
---

Where the server already knows the workspace it now passes it to the store: `load` and
`listEvents` take an optional `{ workspaceId }` scope and `commit` gets `options.workspaceId` on
every save. The built-in stores ignore it, so existing stores keep working; yours may use it to
set a tenant context.
