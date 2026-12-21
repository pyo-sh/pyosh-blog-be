# Server API Spec

## Admin Posts

### GET `/admin/posts`

Auth: `requireAdmin`

Query Parameters:

| Param          | Type    | Default    | Description                                   |
| -------------- | ------- | ---------- | --------------------------------------------- |
| page           | number  | 1          | 페이지 번호                                   |
| limit          | number  | 20         | 페이지당 개수 (max 100)                       |
| status         | string  | -          | `draft` \| `published` \| `archived`          |
| visibility     | string  | -          | `public` \| `private`                         |
| categoryId     | number  | -          | 카테고리 필터                                 |
| tagSlug        | string  | -          | 태그 slug 필터                                |
| q              | string  | -          | 키워드 검색 (title, contentMd)                |
| deletedState   | string  | active     | 삭제 상태 (`active` \| `deleted` \| `all`)    |
| includeDeleted | boolean | false      | 하위 호환용 전체 조회 플래그 (`true` = `all`) |
| sort           | string  | created_at | 정렬 기준 (`created_at` \| `published_at`)    |
| order          | string  | desc       | 정렬 방향 (`asc` \| `desc`)                   |

Response `200`:

```json
{
  "data": [PostDetail],
  "meta": { "page": 1, "limit": 20, "total": 100, "totalPages": 5 }
}
```

## Admin Comments

### PUT `/admin/comments/:id/hide`

Auth: `requireAdmin`

- Hides a comment from `active` to `hidden`
- Request on a `hidden` or `deleted` comment returns `400`

Response `200`:

```json
{ "success": true }
```

### PUT `/admin/comments/:id/restore`

Auth: `requireAdmin`

- Restores a comment from `deleted` or `hidden` to `active`
- Request on an `active` comment returns `400`

Response `200`:

```json
{ "success": true }
```

### DELETE `/admin/comments/bulk`

Auth: `requireAdmin`

Request Body:

```json
{
  "ids": [1, 2, 3],
  "action": "hide|restore|soft_delete|hard_delete"
}
```

- `hide`: `active -> hidden`
- `restore`: `deleted | hidden -> active`
- `soft_delete`: `active -> deleted`
- `hard_delete`: permanently delete selected comments

## Guestbook

### POST `/guestbook`

Auth: `optionalAuth`

OAuth 사용자 Request Body:

```json
{
  "body": "string (trim, 1~2000)",
  "parentId": "number (optional)",
  "isSecret": "boolean (optional, default: false)"
}
```

게스트 사용자 Request Body:

```json
{
  "body": "string (trim, 1~2000)",
  "parentId": "number (optional)",
  "isSecret": "boolean (optional, default: false)",
  "guestName": "string (trim, 1~50)",
  "guestEmail": "string (email, max 100)",
  "guestPassword": "string (4~100)"
}
```

Response `201`:

```json
{ "data": GuestbookEntryDetail }
```

### DELETE `/guestbook/:id`

Auth: `optionalAuth`

OAuth 사용자: body 없이 삭제 가능

게스트 사용자 Request Body:

```json
{ "guestPassword": "string (min 4)" }
```

Response `204`: no content

### `GuestbookEntryDetail` Schema

```json
{
  "id": 1,
  "parentId": null,
  "body": "...",
  "isSecret": false,
  "status": "active|deleted",
  "author": {
    "type": "oauth|guest",
    "id?": 1,
    "name": "...",
    "email?": "...",
    "avatarUrl?": "..."
  },
  "replies": [GuestbookEntryDetail],
  "createdAt": "ISO",
  "updatedAt": "ISO"
}
```

## Asset uploads

`POST /assets/upload` keeps the permanent upload contract (1–5 files, existing metadata and response shape). New permanent and temporary storage keys use a random UUID with an extension derived from the validated MIME type; the supplied filename does not affect storage paths. Existing keys and URLs are preserved. Permanent uploads reserve the Asset row and storage key before writing, then finalize directly to `permanent`. An abandoned reservation without an attachment UUID is recoverable by #131. Synchronous failure compensation can remove the row after the writer has stopped and confirmed file removal. Cleanup of abandoned writers must keep their terminal storage keys until late filesystem I/O can be reconciled, including reservations without an attachment UUID.

Both upload endpoints require a complete closing boundary (`--<boundary>--`, with optional trailing CRLF). A truncated boundary or body returns 400 (`Multipart body ended unexpectedly.`) before any Asset reservation or file write. If a temporary request reaches its part limit first, it returns 413 instead. File and metadata order and network chunk boundaries do not change this contract.

### POST `/assets/upload/temporary`

Admin session and CSRF token required. Send credentials and `X-CSRF-Token`; fetch the token using `GET /auth/csrf-token`. Use `multipart/form-data` with one `files` file part (maximum 10 MB) and one `metadata` text part (maximum 1 MiB) containing a JSON array with exactly one object. Extra parts return 413 and unexpected field names or truncated metadata or an incomplete multipart body return 400.

```json
[{"attachmentId":"f94c6984-9143-443b-8a77-cf757c005df9","displayName":"Hero image","categoryId":2}]
```

`attachmentId` is a required UUID. Optional display name and category fields follow the permanent upload rules. The default category applies when omitted. Supported image MIME types are JPEG, PNG, GIF, WebP, and SVG subject to content checks. A second file returns 413. Success (201) includes exactly one asset.

```json
{
  "assets": [{
    "id": 42,
    "url": "/uploads/2026/12/7b826605-9667-4321-a808-d451adb58518.png",
    "displayName": "Hero image",
    "category": {"id":2,"key":"default","name":"기본","sortOrder":1,"isProtected":true,"createdAt":"2026-12-21T00:00:00.000Z","updatedAt":"2026-12-21T00:00:00.000Z"},
    "mimeType":"image/png","sizeBytes":70,"width":1,"height":1,
    "attachmentId":"f94c6984-9143-443b-8a77-cf757c005df9",
    "retentionStatus":"temporary","expiresAt":"2026-12-24T00:00:00.000Z"
  }]
}
```

A retry with the same admin and attachment ID returns the same Asset ID, URL and first completion expiry. After publication confirms the attachment as permanent (#132), retry returns `retentionStatus: "permanent"` and `expiresAt: null`. A cancelled request may finish on the server. Use a new UUID for a newly attached file.

HTTP 409 preserves `statusCode`, `error`, and `message`, with the following `code` values.

| Code | Meaning |
| --- | --- |
| `ASSET_UPLOAD_IN_PROGRESS` | An existing matching reservation is locked. Retry the same request. |
| `ASSET_UPLOAD_KEY_CONFLICT` | The UUID already belongs to different content or metadata. Use a new UUID. |
| `ASSET_UPLOAD_EXPIRED` | The original asset expired or is being/has been deleted. Use a new UUID. |

### Persistence and cleanup contract (#132 / #131)

- `asset_tb.retention_status` defaults to `permanent`, including legacy inserts. Existing paths and categories stay intact. The migration atomically rejects duplicate storage keys, non-local providers and noncanonical keys (empty, absolute, repeated separators, dot segments, backslashes); investigate any rejected legacy rows before applying it.
- `reserved` records commit a unique storage key and `(upload_admin_id, attachment_id)` before filesystem writes. UUIDs are canonicalized to lowercase. `upload_digest` is SHA-256 of the JSON tuple `[MIME type, trimmed display name or null, requested category ID or null]` followed by the original file bytes. Filename is excluded because temporary extensions derive from MIME. The requested category is hashed before default resolution, so category edits/deletion do not change identity.
- Reservation creation serializes briefly on the admin row and rechecks the attachment key before inserting, avoiding waits on a concurrent file writer. The writer locks the reservation row with `FOR UPDATE NOWAIT`, verifies the digest and writes/reuses the reserved file. Its transaction sets `temporary` and expiry to the first successful completion time plus 72 hours (second precision). `created_at` records reservation creation. A failed/aborted transaction leaves `reserved` and no expiry. A matching retry can recover the file at the same key and synchronizes the file and containing date directories through the upload root before committing. Writes use a unique staging file in a hidden per-key subdirectory of the final directory and atomically rename it after synchronization. Staging paths follow `.<sha256(storageKey)>.upload/<attempt UUID>.upload` relative to the final file directory, are never served by the static route, and are recoverable using the recorded key. Retries and `deleteFile` remove only staging files matching that key. #131 can use `deleteStagedFiles(storageKey)` for abandoned staging files of known attachment keys without removing their permanent files. A lost commit acknowledgement is recoverable through the same key.
- #132 must acquire the same row lock before validating/promoting a non-expired `temporary` record and atomically set `permanent` with null expiry. #131 must acquire the same row lock before claiming expired temporary or abandoned reserved records, then transition through `deleting` to `deleted` after successful idempotent file removal and containing directory synchronization, even when the file was already absent. Reservation recovery age uses `created_at`, independently of the 72-hour TTL. The `deleting` state is retryable by cleanup. Manual deletion claims all permanent assets through `deleting` before file removal and directory synchronization. After confirmed removal, ordinary permanent assets without an attachment UUID can have their rows removed, while permanent assets originating from an attachment retain their `deleted` key records indefinitely. #131 resumes failed manual deletions using their stored keys, including ordinary permanent assets, without expiring active permanent records. No stale request may revive a terminal attachment key. If a disconnected writer can finish disk I/O after its database lock is lost, cleanup can reconcile known terminal reservation storage keys without scanning the upload directory. Never delete files based only on timestamps in the directory.
- Management listing, details, metadata edits and asset deletion target permanent records. Category deletion moves associated records to uncategorized as before. Static `/uploads/` access, CORP and immutable cache are independent of retention. Uploaded documents have a CSP sandbox and restricted resource loading, and SVG validation allows only supported static SVG element types using namespace-aware XML parsing with a maximum element depth of 128. #132 is responsible for authoritative validation at post save.
- Release only after #132 and integration verification. The release-published workflow deploys the server, then the new client can be deployed and #131 cleanup enabled. If an intermediate release is necessary, block the temporary route at the deployment boundary.
