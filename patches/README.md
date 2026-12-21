# Multipart completion errors

`@fastify/multipart@9.4.0` converts Busboy's `Unexpected end of multipart data`
error into normal iterator completion. Once earlier parts have been consumed,
this can allow a truncated upload to reach the storage service.

The patch preserves the parser error so `readUpload` returns 400 before calling
an Asset service. File, field and part limits retain their existing behavior.
The dependency is pinned so an upgrade cannot silently drop this protection.

When upgrading multipart, rerun the streamed closing-boundary cases in
`test/routes/assets.test.ts` and remove the patch only when the upstream iterator
propagates malformed-body errors. The production Dockerfile copies patches before installing. Both it and the
Docker tooling entrypoint use pnpm 10.33.0, matching CI.
