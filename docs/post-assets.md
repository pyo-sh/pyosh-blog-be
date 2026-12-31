# Post asset references (#132)

POST/PATCH `/admin/posts` derive references from the final Markdown image AST
(remark-parse 11 + remark-gfm 4) and thumbnail. The Markdown is stored unchanged.
The native `markdown-parser.cjs` bridge uses dynamic ESM imports on Node 20;
`pnpm build` copies it alongside the compiled CommonJS service.

## URL and authorization contract

- Canonical URLs are `/uploads/{storageKey}`. Query/fragment are ignored for
  identification; percent encoding is decoded once. Keys must match the stored
  key exactly, including case, even with MySQL's case-insensitive collation.
  Trusted-host scheme-relative URLs are also validated as internal images.
  Raw URLs that only become an uploads path after browser dot-segment, escape or
  whitespace normalization are rejected instead of being treated as external.
  Document-relative images such as `../uploads/key` and `uploads/key` are rejected
  when they can resolve into a trusted namespace on the public post or editor
  pages; clients must use canonical `/uploads/key` or an explicitly trusted base.
- Set `ASSET_PUBLIC_BASES` to a comma-separated list of **actual public API
  origins or proxy bases**, for example `https://api.example.com,https://example.com/api`.
  These accept `https://api.example.com/uploads/key`,
  `https://example.com/api/uploads/key`, and `/api/uploads/key`. A same-origin
  deployment must explicitly include its public origin. Neither `CLIENT_URL`
  nor the RSS `BASE_URL` implies a trusted API origin. External images are allowed
  and never looked up by basename or asset ID.
  The checked-in `cloudflared/docker-compose.yml` documents the current production
  route `api.pyosh.com -> blog_container:5500`; configure
  `ASSET_PUBLIC_BASES=https://api.pyosh.com` before the combined server release.
- Dot segments, encoded separators, repeated encodings, controls and ambiguous
  keys are rejected for newly referenced internal images. Existing broken
  permanent destinations can remain in their original field (`contentMd` or
  `thumbnailUrl`), including canonical URL/query/fragment conversion to the same
  storage key. Adding one to the other field, adding a different missing
  destination, or creating a new post with one fails. A rejected request rolls
  back the entire save. Repeating a destination within the same body is one
  field/asset reference; positions and occurrence counts are not compared. Actual
  `pending-upload:` images always fail, including in historical posts.
  Images nested inside an image description are alt text in the Markdown AST;
  only the outer image contributes a rendered destination.
  GFM footnote images count only when their definition is reachable from a
  rendered footnote call. Nested calls are followed once per identifier, including
  cycles; unused definitions cannot promote assets or cause reference errors.
  Ordinary image definitions remain document-wide, including inside unused
  footnotes, with first-wins case-insensitive lookup matching the
  [renderer state](https://github.com/syntax-tree/mdast-util-to-hast/blob/main/lib/state.js).
- Temporary assets require `request.admin.id === uploadAdminId`, a completed
  upload, a present file, and an unexpired 72-hour upload window. Permanent assets
  are shared by all authenticated administrators. Client ID arrays are ignored.
- No separate confirmation endpoint exists. Promotion, reference changes and
  post mutations commit or roll back together. Removed permanent assets remain
  permanent. Soft deletion/restore retains references; hard/bulk deletion uses
  FK cascades. Manual asset deletion detaches references and never deletes posts.

## Frontend errors (#404)

The shared error handler and Zod response schema preserve the following fields.
Clients should use `code` and `invalidReferences`, without parsing the message.
The shared thumbnail input schema trims URLs and limits them to 500 characters,
matching the database column. Oversized values receive the existing generic
validation 400 before any post write; structured asset errors apply after schema
validation.

```json
{
  "statusCode": 409,
  "error": "HttpError",
  "message": "이미지 업로드를 완료하거나 해당 이미지를 다시 선택 또는 제거해 주세요.",
  "code": "ASSET_REFERENCE_UNAVAILABLE",
  "invalidReferences": [
    {
      "field": "contentMd",
      "url": "/uploads/2026/12/example.png",
      "reason": "expired"
    }
  ]
}
```

400 `ASSET_REFERENCE_INVALID`: `pending` (with `placeholderId`) or `invalid`.
409 `ASSET_REFERENCE_UNAVAILABLE`: `expired`, `missing`, `deleting`, `uploading`.
`field` is `contentMd` or `thumbnailUrl`; `url` is the original parsed destination
(Markdown entities/escapes are decoded by the renderer's parser). A normal
409, such as the pinned-post limit, does not carry this reference error code.
Executable HTTP fixtures live in `test/routes/post-assets.test.ts`.

## Lock contract for cleanup (#131)

1. Preserve the existing pinned-post named lock as the outer lock when needed.
2. For PATCH, acquire the post row with `SELECT ... FOR UPDATE` before merging
   omitted fields. Create owns its freshly inserted post row.
3. Discover candidate asset IDs, then lock each asset by primary key in ascending
   order using exclusive **current reads**. Discovery must precede other snapshot
   reads in normal post transactions. Never trust candidate state from a
   REPEATABLE READ snapshot. Check retention, expiry, owner and disk file under
   these locks. Check expiry again immediately before promotion.
4. Lock/update the post's relationship rows after asset locks. Use differences;
   a thumbnail/body duplicate is one relationship.
   Empty relationship ranges can still cause InnoDB gap-lock deadlocks when
   distinct posts acquire their first attachments concurrently. Post create/update
   retries the entire rolled-back transaction at most three times on
   `ER_LOCK_DEADLOCK`, including nested Drizzle error causes; other failures are
   returned immediately. Post saves create/repair tags after asset validation in
   the same retried transaction. Tag identity/slug lookups and the response's tag
   join use current reads to preserve visibility when another transaction creates
   a tag after the candidate snapshot. Preferred/fallback post slug lookups also
   use current reads, so a concurrent same-title save cannot choose a slug hidden
   by that earlier snapshot. Standalone TagService calls retain their
   own transaction boundary.
5. Cleanup/manual deletion acquires asset IDs in the same ascending order, never
   a post row or pinned lock. Claim only eligible state under the lock; commit
   `deleting` before unlinking. A save that wins promotes to permanent and is no
   longer eligible for temporary cleanup. A claim that wins makes the save fail
   with 409. Cleanup must recheck relationship absence under the asset lock and
   must never delete permanent assets, including unreferenced legacy assets.

## Backfill and release ordering

The supported deployment is the single `blog` service in `docker-compose.yml`.
`scripts/deploy.sh` builds the new image while the old server runs, then stops
the old server **before** starting the new container. Its entrypoint runs schema
migrations, backfill and a full verification pass before starting the listener.
A failure exits the entrypoint without admitting write traffic. Stop every other
writer/replica too if deploying outside this single-service topology; do not
perform a rolling deployment across the final backfill boundary.
Compose checks the local `/health/ready` endpoint, including database connectivity,
and deploy uses `up --wait` with a
bounded `DEPLOY_WAIT_TIMEOUT` (default 600 seconds). Image pruning and the success
message happen only after readiness. Failed or repeatedly restarting bootstrap
containers make deployment exit unsuccessfully; inspect their logs and fix the
backfill/configuration while keeping old writers stopped before retrying.

`node build/src/scripts/backfill-post-assets.js` repairs and verifies;
`--verify-only` checks without changing relationship rows and exits unsuccessfully
when gaps remain. Run these with writers stopped, the upload volume mounted and
the same `ASSET_PUBLIC_BASES` as the new server. Every post is included regardless
of status, visibility or trash state. Each post commits separately, so interruption
and reruns are safe. Neither post fields/timestamps nor asset retention changes.
JSON diagnostics distinguish `external`, `missing`, `ambiguous`, `invalid`,
`pending` and `unavailable` references. Review these deployment logs for legacy
exceptions; verification checks every resolvable, present permanent asset while
leaving historical missing/external files untouched.
External/invalid destinations and pending IDs are omitted from diagnostics; internal URL
credentials, query strings and fragments are removed before reporting. Post IDs,
fields and reasons identify the content requiring inspection without logging
private signed image URLs.

References are deduplicated by field and parsed URL before validation or
diagnostics. Each locked transaction checks a storage key's file once, including
when body and thumbnail use different query strings. Repeating a Markdown image
definition therefore does not multiply disk checks or error response entries.

#130 and #132 must be released together after integration verification. Merging
this PR does not publish a release or deploy. Deploy the server before enabling
the new client (#404). Enable #131 cleanup only after the new client is verified.

## Temporary asset cleanup (#131)

Leave `ASSET_CLEANUP_ENABLED=false` (default) on all instances until migrations
through 0015, legacy permanent backfill, post reference verification, and the
#404 editor rollout and compatibility checks have succeeded. Verify the shared
upload volume and `ASSET_PUBLIC_BASES` on every instance. Stop old writers before
backfill. Review legacy URL diagnostics and run the verify-only command above.
Set `ASSET_CLEANUP_ENABLED=true` and restart to opt in. Startup can delete
already expired files immediately. Take a consistent database and volume backup
before enabling.

Fastify checks the last completed Asia/Seoul date in `asset_cleanup_run_tb` on
startup and at midnight (15:00 UTC the previous day). One catch-up pass covers
all missed days. A database-scoped MySQL named lock serializes instances. The
worker owns a dedicated session until completion or disconnect. Shutdown stops
the timer and waits for the active pass before closing the database pool.
Missing origins, verification failures, inconsistent post relationships and
ambiguous, invalid, pending or unavailable references block the pass. Review
the backfill diagnostics before retrying. External and historical missing URLs
follow the #132 policy.

Batches of 100 use an inclusive UTC expiry cutoff, fixed at the start of the
pass. A failed editor reservation becomes eligible after one hour from creation.
The writer holds its asset lock through file I/O and confirmation. Cleanup waits
for that lock and rechecks state and relationships. Only recorded storage keys
are used. An absent file is a successful unlink. Permanent reservations and
manual deletion claims remain outside this job.

Inspect the `Asset cleanup` log for day, removed, failed and skipped counts.
Individual errors include the asset ID. Failed runs leave the date incomplete
and retry after one minute, doubling the delay up to one hour per instance.
Verification warnings include post IDs and reasons without URLs. A committed
`deleting` row with `cleanup_claimed=1` survives crashes and failed unlinks.
After durable unlink the retained `deleted` tombstone prevents reuse of the
attachment ID or storage key. Reattach with a fresh ID after expiry.

Before rollback, disable cleanup on every instance, stop and drain workers,
and keep the migration and tombstones. Do not restore old writers while claims
are unresolved. Reconcile the database and volume from the same backup if
restoration is necessary. Repeat verification before re-enabling.

### Expiry migration preflight

Before 0015 stop writers, back up the table and confirm that the migration
connection uses the same MySQL session timezone as the previous upload writers.
Compare `SELECT @@session.time_zone, @@system_time_zone` on both connections
and check sample `CAST(expires_at AS CHAR)` values against the UTC deadlines
returned by the upload API. Stop if they differ or writers used mixed zones.
Reconcile affected rows against recorded upload responses before resuming.

Drizzle wrote UTC wall time into a TIMESTAMP. Migration 0015 converts that
displayed value to DATETIME in the old writer zone so later session changes
cannot shift the deadline. Verify the same samples after migration. Do not
change the database timezone as part of this rollout. Reservation age uses
the Unix timestamp of the database-generated creation time.
