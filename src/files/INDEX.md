# src/files: Files records in Postgres, their bytes in a byte store, and resumable direct uploads

Covers: `src/files/`

A file artifact (a "Files record") is a row in `file_artifacts`: id, owner scope, name, path, mimetype, size and a `blob_key` that names the bytes in a byte store (S3 or a local directory). This directory holds the artifact store interface and its Postgres implementation, the byte stores, the edit-in-place protocol, and direct uploads, where a client sends 64 MiB parts straight to S3 with presigned URLs and the server then publishes the finished object as an artifact. Nothing here decides who may read or write a file: callers do, and the helpers take an `authorize` callback. Example: the upload helper posts a manifest to `POST /v1/files/uploads`; `src/files/direct-file-upload.ts#async begin` opens an S3 multipart upload and inserts a `file_uploads` row; `src/files/direct-file-upload.ts#async sign` returns a presigned URL per part; `src/files/direct-file-upload.ts#async complete` checks the parts and the finished object and calls `publish`, and the upload id becomes the artifact id.

## Entry points

- `src/files/postgres-file-artifact-store.ts#createPostgresFileArtifactStore`: built once at `src/wiring.ts#createPostgresFileArtifactStore(databaseUrl, durableBytes("", "docstore"))` and passed around as `files`. The byte store is `src/wiring.ts#const durableBytes`; when it is S3 and when local disk is in `src/INDEX.md`.
- `src/files/direct-file-upload.ts#createDirectFileUploads`: built at `src/wiring.ts#const fileUploads` under the same S3 condition, otherwise `undefined`. Its HTTP surface is `src/api/routes/file-uploads.ts#fileUploadRoutes` (`/v1/files/upload-client` and `/v1/files/uploads…`).
- Timers, every 60 s: the upload sweep (`src/files/direct-file-upload.ts#async sweep`, first run at start) and `reclaimBlobs` (`src/wiring.ts#fileEditBlobSweeper`). Both start in `src/wiring.ts#startBackground` (background work gate: see `src/INDEX.md`, `BACKGROUND_WORK_ENABLED`).
- `put` (store bytes, then insert the row) is called from `src/api/app-sessions.ts#uploadFileForViewer`, `src/api/routes/admin/files.ts#uploadAdminFile`, `src/core/attachments.ts#registerArtifact`, `src/playgrounds/playground.ts#createPlaygroundArtifact` and `src/core/orchestrator/next-prompt.ts#rebuildProfile`.
- `replaceContent` (edit in place) has one caller, `src/api/app-sessions.ts#editFileForViewer`, behind `PUT /v1/files/:id/content` (`src/api/routes/blobs.ts#editFile`).
- `src/files/artifact-data-cache.ts#cachedArtifactData`: called from `src/agent/replay-images.ts#artifactImageLoader` and `src/core/documents.ts#loadDocumentInputs`.
- CLI: `src/files/upload-client.py#def main`, served as is by `GET /v1/files/upload-client`. Arguments: a file path, `--state`, `--scope`, `--name`, `--list`, `--abort ID…`.

## Can and can't

- Can't: use direct uploads without S3. Every route in `fileUploadRoutes`, the helper download included, answers 501 `not_configured` when `fileUploads` is absent (`src/api/routes/file-uploads.ts#direct uploads require S3`). `put` and `replaceContent` work on either byte store.
- Direct upload limits: 0 to 100 GiB per file (`src/files/direct-file-upload.ts#MAX_DIRECT_FILE_BYTES`); fixed 64 MiB parts with one base64 SHA-256 per part declared at `begin` (`src/files/direct-file-upload.ts#FILE_UPLOAD_PART_SIZE`); the upload expires 24 hours after `begin` (`src/files/direct-file-upload.ts#UPLOAD_TTL_MS`); a part URL is signed only while the upload is `pending`, lives at most 15 minutes and never past the expiry (`src/files/direct-file-upload.ts#URL_TTL_SECONDS`).
- Quota per actor: at most 4 unfinished uploads and 500 GiB of unfinished declared bytes, else 429 `upload_quota` (`src/files/file-upload-store.ts#MAX_ACTIVE_UPLOADS`, `src/files/file-upload-store.ts#MAX_ACTIVE_UPLOAD_BYTES`). `completing` and `aborting` rows count; expired `pending` rows do not (`src/files/file-upload-store.ts#HOLDS_QUOTA`).
- `begin` is idempotent with a `requestId` of 32 lowercase hex characters: the same manifest returns the existing upload; a different manifest, or an id an artifact already uses, is a 409 (`src/files/direct-file-upload.ts#request ID already used`).
- `complete` can be retried: a `complete` upload returns its artifact again, and a retry after S3 already finished the object skips to publishing (`src/files/direct-file-upload.ts#verifyObject`). It checks every part's number, size and checksum against the manifest (`src/files/direct-file-upload.ts#upload parts are incomplete or do not match the manifest`), then the object's size, composite checksum and `qm-upload` metadata. It answers 410 when the multipart upload is gone and no object exists (the row becomes `failed`), and 409 for an expired `pending`, `aborting` or `aborted` upload.
- Can't: abort once completion has started (`src/files/direct-file-upload.ts#upload completion has already started`). Aborting an `aborted` or `failed` upload is a no-op.
- Which scope an upload may target and who may see an upload are decided in the route (`src/api/routes/file-uploads.ts#uploadScope`, `src/api/routes/file-uploads.ts#const visible`). This code trusts the `actorId` and `scopeId` it is given.
- `put` is idempotent by id: when the id exists it returns the stored artifact with `created: false` and never reads the new data (`src/files/postgres-file-artifact-store.ts#if (existing) return { artifact: existing, created: false }`).
- Can't: reuse a deleted id. `delete` writes a tombstone and `publish` throws `FileArtifactDeletedError` for a tombstoned id (`src/files/postgres-file-artifact-store.ts#SELECT id FROM file_artifact_deletions`). `put` reaches that check only after it has stored the bytes.
- Can't: `publish` an edit blob key (`src/files/postgres-file-artifact-store.ts#cannot publish private edit blob key`).
- Disabled artifacts are invisible to `get` (unless `includeDisabled`), `getMany`, `open`, `openArtifact`, `resolveByIds`, and to lists unless `includeDisabled` (`src/files/postgres-file-artifact-store.ts#if (!r.enabled && !opts?.includeDisabled) return null`).
- Edit in place: `replaceContent` swaps `blob_key`, `sha256` and `size_bytes` only if the artifact is enabled, still owned by the scope of the copy the caller holds, has a blob, and its current blob key satisfies the precondition (`*`, or one of the strong ETags; a file's ETag is its quoted blob key, `src/files/file-artifact-store.ts#fileEtag`). The same statement writes an `audit_log` row with action `file.edit` (`src/files/postgres-file-artifact-store.ts#'file.edit'`). Results: `ok`, `stale` (precondition failed), `expired` (the staged blob's row was already claimed for reclaim or is gone, `src/files/postgres-file-artifact-store.ts#had_intent`), `aborted` (the `beforeCommit` hook returned a reason).
- Byte store keys: `put` without a key stores under `files/<sha256>`, so equal content shares one blob; an explicit key must be an edit key (`src/files/durable-byte-store.ts#invalid edit blob key`). The local and S3 stores answer `null` from `open` and do nothing in `delete` for a key that does not match `src/files/durable-byte-store.ts#const BLOB_KEY`; the memory store does not check.
- Size caps are the caller's: `put` enforces `maxBytes` only when given and throws `ByteSourceTooLargeError` (`src/files/durable-byte-store.ts#ByteSourceTooLargeError`). Four of the five `put` callers pass a cap (`src/core/attachments.ts#MAX_ATTACHMENT_BYTES` or the playground's own); `rebuildProfile` passes none. Direct uploads never go through `put`; their cap is the 100 GiB above.
- Listing: page size defaults to 50 and is capped at 200 (`src/files/file-artifact-store.ts#MAX_LIMIT`); the cursor is the last row's `created_at` and id (`src/files/file-artifact-store.ts#encodeCursor`).
- Deleting bytes: `delete` writes the tombstone and removes the row, no bytes (`src/files/postgres-file-artifact-store.ts#DELETE FROM file_artifacts WHERE id=$1`). Nothing here deletes `files/<sha256>` or `files/uploads/…` blobs. Edit blobs are deleted: when an artifact is deleted or edited again, the trigger `db/schema.sql#retire_file_edit_blob` queues its old edit blob for reclaim 15 minutes later, and `src/files/postgres-file-artifact-store.ts#async reclaimBlobs` deletes queued blobs.
- Can't: call `cachedArtifactData` with no tenant bound; the key includes the tenant and the lookup throws (`src/tenants/context.ts#No tenant is bound to this work`).
- Upload helper: needs `curl` on the path, `AGENT_API_URL` and `AGENT_API_TOKEN`. For an upload the token must be a capability token: the helper decodes it and reads `actorId`, and `scopeId` unless `--scope` is given, from its claims (`src/files/upload-client.py#claims["actorId"]`). It rejects malformed checkpoints before resume or cancellation (`src/files/upload-client.py#def load_state`) and checks every `--abort` ID before the first deletion. Curl ignores user configuration and URL globbing, allows only HTTP(S), and retries transient failures with backoff (`src/files/upload-client.py#def request`).

## State

- `file_artifacts`: one row per file (`db/schema.sql#CREATE TABLE public.file_artifacts`). This store always inserts kind `file` and source `live` (`src/files/postgres-file-artifact-store.ts#INSERT INTO file_artifacts`). Durable.
- `file_artifact_deletions`: tombstones of deleted ids. Durable; nothing here removes them.
- `file_edit_blobs`: one row per edit blob awaiting reclaim, with `reclaim_after` and `claim_token`. `replaceContent` inserts one before writing the bytes, with a 24-hour lease (`src/files/postgres-file-artifact-store.ts#EDIT_STAGE_LEASE_MS`), and deletes it when the edit commits; `reclaimBlobs` deletes the row after deleting the blob. Claims go through `db/schema.sql#claim_reclaimable_file_edit_blobs`, 100 rows per call.
- `file_uploads`: one row per direct upload: `id`, `actor_id`, `state`, `size_bytes`, `expires_at`, `next_attempt_at`, and the whole record as JSON in `data` (`src/files/file-upload-store.ts#INSERT INTO file_uploads`). States: `pending` → `completing` → `complete`; `pending` → `aborting` → `aborted`; `pending` or `completing` → `failed`. `db/schema.sql#claim_expired_file_uploads` hands the sweep up to 100 expired unfinished rows and pushes `next_attempt_at` out by a minute.
- Blob keys (`src/files/durable-byte-store.ts#const BLOB_KEY`): `files/<sha256>` for content-addressed blobs, `files/uploads/<id>` (optionally with a tenant segment) for direct uploads, `files/edits/<tenant hex>/<random hex>` for edited content.
- S3: objects under the configured prefix plus in-flight multipart uploads. The upload sweep aborts multipart uploads under `files/uploads/` older than 24 hours that no `completing` row holds (`src/files/direct-file-upload.ts#ListMultipartUploadsCommand`); `reclaimBlobs` aborts abandoned ones under `files/edits/` (`src/files/durable-byte-store.ts#async abortAbandonedEdits`).
- Local byte store: files under `<dir>/files/`, written as `.part` then renamed (`src/files/durable-byte-store.ts#createLocalDurableByteStore`). The S3 store spools each `put` to a temp dir named `qm-files-*` before uploading, so a `put` needs local disk for the whole file.
- Advisory locks: `file-uploads:<actor>` around the quota check, `file-path:<owner>:<path>` for `reuseExistingPath`, `file-artifact:<id>` for publish and delete.
- In memory, per process, not durable: an LRU of loaded artifact data capped at 64,000,000 characters, keyed by tenant, use, artifact id and sha256 (`src/files/artifact-data-cache.ts#verifiedData`).
- On the client: a JSON state file next to the uploaded file, `.qm-upload-<hash of the file name>.json`, unless `--state` is given (`src/files/upload-client.py#.qm-upload-`).

## Already here, don't rebuild

- Deterministic artifact ids from a seed: `src/files/file-artifact-store.ts#fileArtifactId`. Artifact paths: `src/files/file-artifact-store.ts#artifactPath`.
- Load many artifacts and filter by an authorization callback: `src/files/file-artifact-store.ts#loadAuthorizedArtifacts`. Re-check later that they are still readable and unchanged: `src/files/file-artifact-store.ts#recheckAuthorizedArtifacts`.
- Open bytes for an artifact you already authorized, refusing if its owner scope or blob changed meanwhile: `src/files/file-artifact-store.ts#openAuthorizedArtifact`.
- Newest file with a given name in a scope, as text: `src/files/file-artifact-store.ts#latestOwnedFile`.
- `If-Match` parsing and matching: `src/files/file-artifact-store.ts#parseIfMatch`, `src/files/file-artifact-store.ts#matchesEditPrecondition`.
- S3 composite checksum of part checksums: `src/files/direct-file-upload.ts#multipartChecksum`.
- A byte store for tests: `src/files/durable-byte-store.ts#createMemoryDurableByteStore` (no importer outside `test/`).
- Wiring's one byte store builder, `src/wiring.ts#const durableBytes`, is reused with other prefixes (`src/wiring.ts#bytesFor`, `src/wiring.ts#archiveBytes`, `src/wiring.ts#sessionShareBytes`; what each holds is in `src/INDEX.md`).
- Lookalikes inside: `put` (bytes and row) / `publish` (row for bytes already stored). `open(id)` (re-reads the row) / `openArtifact(artifact)` (trusts the row passed in). `listOwnedByScopes` / `listDocuments` (adds shared refs and collapses copies of the same content per scope, `src/files/postgres-file-artifact-store.ts#SELECT DISTINCT ON`). `FileUploadStore` (rows and quota) / `DirectFileUploads` (the protocol against S3). `FileUploadError` (carries an HTTP status) / `ByteSourceTooLargeError`.
- Lookalikes outside: the staging-store lookalike is described in `src/persistence/INDEX.md` (Already here). `POST /v1/files/upload` (`src/api/routes/blobs.ts#/v1/files/upload`) sends bytes through the server into `put`; `POST /v1/files/uploads` starts a direct upload.

## Files

| File                                        | What it is                                                                                                                                                  |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/files/artifact-data-cache.ts`          | Process-wide LRU for loaded artifact data. Exports `cachedArtifactData`.                                                                                    |
| `src/files/direct-file-upload.ts`           | Direct-to-S3 multipart upload protocol and its sweep. Exports `createDirectFileUploads`, `DirectFileUploads`, `multipartChecksum`, `FILE_UPLOAD_PART_SIZE`. |
| `src/files/durable-byte-store.ts`           | `DurableByteStore` interface with memory, local-disk and S3 implementations; blob key builders and parsers.                                                 |
| `src/files/file-artifact-store.ts`          | `FileArtifact` and `FileArtifactStore` types plus store-independent helpers: ETag and `If-Match`, authorized load and open, ids, paths, cursors.            |
| `src/files/file-upload-store.ts`            | `file_uploads` SQL: insert with quota, state transitions, claims. Exports `createPostgresFileUploadStore`, `FileUploadError`, `MAX_ACTIVE_UPLOADS`.         |
| `src/files/postgres-file-artifact-store.ts` | Postgres `FileArtifactStore`: put, publish, list, edit in place, reclaim edit blobs, delete.                                                                |
| `src/files/upload-client.py`                | Standalone Python CLI the API serves; uploads a file through the direct-upload routes with resume, list and abort.                                          |

## Tests

- Runner and Postgres needs: root `INDEX.md` (Tests).
- The four test files that build the S3 byte store or direct uploads use a stub or fake S3 client; none needs a real bucket.
- `test/postgres-file-artifact-store.test.ts`: `put` idempotent by id, keyset listing and filters, delete fences `publish`, `replaceContent` outcomes, edit-blob reclaim, documents grouped by content hash.
- `test/file-artifact-store.test.ts`: `files/<sha256>` keys dedupe; delete removes the row, not shared bytes.
- `test/direct-file-upload.test.ts`: the upload state machine on the Postgres upload store with a fake S3 client and clock: 24-hour cap, signed parts bind size and checksum, idempotent begin and complete, deleted files stay deleted, wrong-tenant keys rejected.
- `test/postgres-file-upload-store.test.ts`: the quota holds across store instances; one state transition wins; publishing a file completes its upload.
- `test/durable-s3-file-stream.test.ts` (no Postgres, stub S3 passed as `_client`): S3 `put` streams multipart parts and aborts on failure; `abortAbandonedEdits` paging.
- `test/file-upload-client.test.ts` spawns `python3` on `src/files/upload-client.py` against a loopback HTTP server: resume, changed file, changed destination, quota list and abort.
- `test/tenant-background-serving.test.ts`, `test/tenant-background-sweeps.test.ts`: upload and edit-blob claims skip tenants that are not serving; the upload sweep works each row under its tenant.
- `test/files-http.test.ts`: at the app layer, edits need a strong ETag and write role.

## Traps

- No production code disables an artifact: `src/files/postgres-file-artifact-store.ts#async setEnabled` has no caller outside tests (other methods named `setEnabled` belong to crons, monitors, webhooks, loop ingress, feature flags and client code).
- `publish` with `reuseExistingPath` returns the newest enabled artifact with the same owner scope and path instead of inserting (`src/files/postgres-file-artifact-store.ts#input.reuseExistingPath`), but only `test/postgres-file-artifact-store.test.ts` passes it.
- `begin` always stores the tenant-less key `files/uploads/<id>` (`src/files/direct-file-upload.ts#blobKey: untenantedUploadKey(id)`). The tenant-prefixed form is accepted by `blobKeyFor` and by the sweep, but only tests call `src/files/durable-byte-store.ts#uploadBlobKey`.
- Directly uploaded artifacts have `sha256: null` (`src/files/direct-file-upload.ts#sha256: null`) and `createdAt` set to when the upload began. Image replay and inline document loading skip artifacts without a sha256 (`src/agent/replay-images.ts#!artifact.sha256`, `src/core/documents.ts#!artifact.sha256`), and `listDocuments` falls back to the id when collapsing copies.
- Two database triggers act on `file_artifacts` writes, outside this code: `db/schema.sql#complete_published_file_upload` marks a `completing` upload `complete` when its artifact row is inserted, before the code's own transition; `retire_file_edit_blob` is described under Deleting bytes.
- `replaceContent` uploads the new bytes before it checks the precondition. A stale or aborted edit leaves a blob behind that is queued for reclaim, not deleted inline (`src/files/postgres-file-artifact-store.ts#const expedite`).
- A `FileUpload` read from the store takes `state` from the column and everything else from the `data` JSON; `transition` updates the column only, so `data.state` goes stale (`src/files/file-upload-store.ts#const decode`).
- The sweep finishes expired uploads stuck in `completing` instead of aborting them (`src/files/direct-file-upload.ts#row?.state === "completing"`).
- `complete` on an upload whose artifact was deleted answers 410 and still moves the row to `complete` (`src/files/direct-file-upload.ts#published file was deleted`).
- `createDirectFileUploads` builds its own `S3Client` even when one is injected, and the default presigner uses it (`src/files/direct-file-upload.ts#nativeClient`). Wiring injects a client and a presigner only when `AWS_ENDPOINT_URL_S3` is set, and that presigner does not pass the `signableHeaders` and `unhoistableHeaders` options the default one does (`src/wiring.ts#presign: (command, expiresIn)`).
- The part size and the size limit are repeated outside the constants: `src/files/upload-client.py#PART_SIZE`, the error text `src/files/direct-file-upload.ts#one base64 SHA-256 per 64 MiB part`, and the prose agents read at `src/api/agent-api-catalog.ts#Up to 100 GiB per file`. The server rejects a manifest whose checksum count does not match its own part size.
- `loadAuthorizedArtifacts` puts an id in `failed` only when loading or the `authorize` callback throws. An artifact that is missing, disabled or not authorized is simply absent from both results.
- A cache hit in `cachedArtifactData` returns without calling `load`, so the open-time checks in `load` do not run again; both callers authorize before and re-check after.
- `reclaimBlobs` expects each claimed id as `<blob key> <claim token>` separated by one space (`src/files/postgres-file-artifact-store.ts#id.indexOf(" ")`).
- An unparsable mimetype is stored as `application/octet-stream` (`src/files/postgres-file-artifact-store.ts#storedMimetype`).
- `put` on the local store names the temp file `<key>.part` for edit keys; `delete` of an edit key also removes that `.part` file (`src/files/durable-byte-store.ts#if (isEditBlobKey(blobKey)) await rm`).
