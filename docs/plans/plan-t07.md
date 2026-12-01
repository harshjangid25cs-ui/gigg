# Plan: T07 — Private Cloudflare R2 Storage, Presigned Uploads/Reads & HEAD Verification

**Task id:** T07  
**Docs read:** `AGENTS.md`, `docs/TASKS.md` (T07), `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/SECURITY.md`, `docs/STATE_MACHINE.md`, `docs/DECISIONS.md`, `docs/schema.dbml`, `.agents/rules/00-no-guessing.md`, `.agents/rules/storage.md`, `.agents/rules/security.md`, `.agents/skills/add-api-route/SKILL.md`  
**Existing code inspected:** `lib/config.ts`, `lib/env.ts`, `lib/auth.ts`, `lib/db.ts`, `lib/api/errors.ts`, `lib/api/validation.ts`, `package.json`, `.env.example`  
**Provisional defaults used:** P-21 (presigned URL expiry `300` seconds for both PUT and GET; allowed MIME types `image/jpeg`, `image/png`, `image/webp`)

---

## Ambiguities & Open Questions (Stopping before installing packages or writing code)

Per `AGENTS.md` Hard Rules 1 & 10 and `.agents/rules/00-no-guessing.md`, **no dependencies will be installed and no code will be written until you answer Q1–Q6 and reply `APPROVED T07 PLAN`.**

### Q1 (Missing Env Var Names — Blocking): Exact R2 server environment variable names
- `docs/SECURITY.md` and `.agents/rules/storage.md` require R2 credentials and `ACCOUNT_ID` in server-only env vars (`DATABASE_URL` / `CRON_SECRET` pattern, never `NEXT_PUBLIC_*`), but no exact env var names exist in `docs/` yet.
- **Proposed names in `getStorageEnv()` (`lib/env.ts`) and `.env.example`:**
  - `R2_ACCOUNT_ID` (alphanumeric Cloudflare account ID, used only to construct `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`)
  - `R2_ACCESS_KEY_ID`
  - `R2_SECRET_ACCESS_KEY`
  - `R2_BUCKET_NAME`
- Also `.agents/rules/storage.md` requires documenting a bucket CORS rule for the app origin (`PUT`, `GET`). We can document placeholder origin `https://<APP_ORIGIN>` in `docs/ARCHITECTURE.md` (no env var needed for server CORS doc).
- Confirm these exact 4 env var names?

### Q2 (Missing Tunable — Blocking): `UPLOAD_MAX_BYTES` numeric value
- `.agents/rules/storage.md` references `UPLOAD_MAX_BYTES` and `docs/ARCHITECTURE.md` requires all tunables in `lib/config.ts`, but neither defines the byte limit.
- **Proposed value:** `5 * 1024 * 1024` (`5_242_880` bytes = 5 MiB) for phone-camera service photos, matching `PRESIGN_PUT_TTL_S = 300` and `PRESIGN_GET_TTL_S = 300` (P-21).
- Confirm `5_242_880` bytes (5 MiB) or specify another limit (e.g., 10 MiB)?

### Q3 (Dependencies — Blocking): New npm packages
- Requesting approval to install:
  - `@aws-sdk/client-s3`
  - `@aws-sdk/s3-request-presigner`
- Note: Wait until `APPROVED T07 PLAN` before running `npm install`.

### Q4 (Presign State & Role Rules — Blocking): Allowed `(purpose, role, job.status)` combinations
`POST /api/uploads/presign` checks that the caller participates in the job and that the job is in a state allowing that `purpose` (`API_CONTRACTS.md` line 46: `403 not on this job; 422 type, size, or state not allowed`). Please confirm this exact matrix:

| `purpose` | Allowed Role / Party on Job | Allowed `jobs.status` |
|---|---|---|
| `before_photo` | `customer` (`customer_id = actor`) | `queued_for_drive`, `open`, `assigned`, `arrived_on_site`, `in_progress` |
| `after_photo` | `worker` (`worker_id = actor`) | `in_progress` |
| `revision_photo` | `worker` (`worker_id = actor`) | `in_progress` |
| `claim_photo` | `customer` (`customer_id = actor`) | `paid_initial` |
| `dispute_evidence` | `customer` (`customer_id = actor`) or `worker` (`worker_id = actor`) | `in_progress`, `payment_failed`, `rework_in_progress`, `disputed` |
| `message_attachment` | `customer` (`customer_id = actor`) or `worker` (`worker_id = actor`) | Job's `channel_closed_at IS NULL` and `status` not in terminal states (`closed`, `expired`, `cancelled_by_customer`, `cancelled_by_worker`) and (for worker) `status <> 'open'` |

*(Note: In T08/T17, `warranty_claims` can also have a `rework_worker_id`; since `POST /uploads/presign` contract lists `Role: C, W` and rework worker is not `jobs.worker_id`, is excluding rework workers from `POST /uploads/presign` or also checking `warranty_claims.rework_worker_id` for `dispute_evidence` / `message_attachment` desired? Keeping it to `customer_id`/`worker_id` or also allowing `rework_worker_id` on `rework_in_progress` is simple — let me know!)*

### Q5 (`403` vs `404` under RLS for `/api/uploads/presign` & `/api/files/sign-read`)
- For `POST /api/uploads/presign`: `API_CONTRACTS.md` lists `Errors: 403 not on this job; 422 type, size, or state not allowed`. When querying `public.jobs WHERE id = job_id` inside `withActor` yields 0 rows (either non-existent UUID or another tenant's job), should we return **`403 forbidden`** ("not on this job") matching the contract and avoiding cross-tenant ID probing?
- For `POST /api/files/sign-read`: `API_CONTRACTS.md` lists `Errors: 403 caller cannot read the owning row; 404 unknown key`. When searching all owning columns (`jobs.before_photo_path`, `jobs.after_photo_path`, `price_revisions.photo_path`, `warranty_claims.claim_photo_path`, `disputes.evidence_paths @> to_jsonb(key)`, `job_messages.attachment_path`) inside `withActor`:
  - Disallowed role (none — contract allows `C, W, A, O`, though `society_admin` (`A`) has zero read grants on any of those 5 tables per `SECURITY.md`!) -> `403 forbidden` when `actor.role === 'society_admin'`.
  - Any other caller where RLS returns 0 matching rows across all 5 tables -> `404 not_found` ("Unknown or inaccessible object key", no existence oracle), OR do you want an existence check returning `403` if the key belongs to another user's row?

### Q6 (`Needs bucket access` in `docs/TASKS.md`): Test boundaries
- Without live Cloudflare R2 credentials in local/CI environments, our implementation provides:
  - Offline unit tests (mocked S3/presigner) covering key generation, MIME/size limits, 300s expiry, `Cache-Control: no-store`, `HeadObject` validation + `DeleteObject` cleanup on mismatch.
  - Real Docker Postgres integration tests (`giggs_app_local`, `assertLocalDbUrl`) with an injected mock R2 signer/HEAD client proving real RLS enforcement on `/uploads/presign` and `/files/sign-read`.
- When you later configure R2 credentials in `.env.local` and deploy the bucket CORS rule, live smoke-testing will work immediately against `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`. Confirm this test boundary for T07?

---

## 1. Proposed Files & Dependencies

### Dependencies to install (upon approval)
- `@aws-sdk/client-s3`
- `@aws-sdk/s3-request-presigner`

### Files to add / update
| File | Purpose |
|---|---|
| `package.json`, `package-lock.json` | Add `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` |
| `lib/config.ts` | Add `STORAGE_CONFIG` (`PRESIGN_PUT_TTL_S: 300`, `PRESIGN_GET_TTL_S: 300`, `UPLOAD_MAX_BYTES`, `ALLOWED_IMAGE_MIME_TYPES`, `UPLOAD_PURPOSES`, extension map) |
| `lib/env.ts`, `.env.example` | Add `storageEnvSchema` / `getStorageEnv()` (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`) + non-secret `.env.example` placeholders; `getRuntimeEnv()` keeps requiring `DATABASE_URL` only |
| `lib/storage.ts` | R2 `S3Client` factory (`region: "auto"`, R2 S3 API endpoint, `requestChecksumCalculation: "WHEN_REQUIRED"`, `responseChecksumValidation: "WHEN_REQUIRED"`), opaque key builder, `createPresignedUploadUrl`, `createPresignedReadUrl`, `verifyUploadedObject` (with `DeleteObject` cleanup on validation failure) |
| `lib/api/handlers/uploads.ts` | Handler factory `createPresignUploadHandler` for `POST /api/uploads/presign` |
| `lib/api/handlers/files.ts` | Handler factory `createSignReadHandler` for `POST /api/files/sign-read` |
| `app/api/uploads/presign/route.ts` | `export const runtime = "nodejs"; export const POST = createPresignUploadHandler();` |
| `app/api/files/sign-read/route.ts` | `export const runtime = "nodejs"; export const POST = createSignReadHandler();` |
| `docs/ARCHITECTURE.md` | Document exact R2 bucket CORS rule (`AllowedOrigins: [<APP_ORIGIN>]`, `AllowedMethods: ["PUT", "GET"]`, `AllowedHeaders: ["Content-Type"]`, `MaxAgeSeconds: 3600`) |
| `tests/unit/storage.test.ts` | Offline unit tests (mocked S3 client & presigner) |
| `tests/integration/files-api.test.ts` | Integration tests against Docker Postgres (`giggs_app_local`, `assertLocalDbUrl`) |

No SQL migrations required (all photo/attachment columns and RLS policies on `jobs`, `price_revisions`, `warranty_claims`, `disputes`, `job_messages` already exist from T01 & T03).

---

## 2. Detailed Design (`lib/storage.ts` & Route Handlers)

### 2a. Cloudflare R2 Client Configuration (`lib/storage.ts`)
- Endpoint strictly `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` (never a public or custom domain).
- `region: "auto"`, explicit `{ accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY }`.
- `requestChecksumCalculation: "WHEN_REQUIRED"` and `responseChecksumValidation: "WHEN_REQUIRED"` so AWS SDK v3 does not inject unsupported `x-amz-checksum-crc32` / `x-amz-sdk-checksum-algorithm` query headers into browser PUT/GET presigned URLs.

### 2b. Opaque Key Generation & Validation
- Client filenames and paths are **never** accepted.
- Server generates: `jobs/${jobId}/${purpose}/${crypto.randomUUID()}.${ext}` where `ext` comes from `MIME_TO_EXT[contentType]` (`image/jpeg -> jpg`, `image/png -> png`, `image/webp -> webp`).
- Canonical key validator checks: `^jobs/([0-9a-f-]{36})/(before_photo|after_photo|revision_photo|claim_photo|dispute_evidence|message_attachment)/([0-9a-f-]{36})\.(jpg|jpeg|png|webp)$`.

### 2c. `HeadObject` Verification Helper (`verifyUploadedObject`)
Called by downstream save flows (T08/T09/T10/T13/T17) before saving any key to Postgres:
1. Validate `objectKey` starts with `jobs/${expectedJobId}/${expectedPurpose ? expectedPurpose + "/" : ""}` and matches canonical format; reject otherwise (`422 rule_violation`).
2. Issue `HeadObjectCommand({ Bucket, Key: objectKey })`. If 404/NoSuchKey -> reject (`422 rule_violation`, object missing).
3. Inspect `ContentType` (normalized lowercase before `;`) and `ContentLength` (`> 0 && <= STORAGE_CONFIG.UPLOAD_MAX_BYTES`).
4. **Cleanup on invalid object:** If `HeadObject` found an object but type or size is invalid, immediately execute `DeleteObjectCommand({ Bucket, Key: objectKey })` (best-effort) before throwing `422 rule_violation` per `.agents/rules/storage.md` line 9.

### 2d. `POST /api/uploads/presign`
- Request schema (`z.strictObject`):
  `{ job_id: z.uuid(), purpose: z.enum(UPLOAD_PURPOSES), content_type: z.enum(ALLOWED_IMAGE_MIME_TYPES), size: z.number().int().positive().max(UPLOAD_MAX_BYTES) }`
  *(Wait: wrong MIME or oversize throws `422 rule_violation` per `API_CONTRACTS.md` line 46: `422 type, size, or state not allowed`, while missing fields / wrong types / unknown keys throw `400 validation_failed`! So we validate structure strictly with Zod (`400`) and check `content_type` allowlist + `size <= UPLOAD_MAX_BYTES` + job `status` as rule checks (`422`) so errors match the exact contract!)*
- Auth: `resolveServerActor(verifier, request)` (`401`/`403`); role must be `"customer"` or `"worker"` (`403`).
- Inside `withActor(actor, ...)`: query `jobs` (`id, customer_id, worker_id, status, channel_closed_at`) -> check ownership & state machine rules per **Q4** (`403` / `422`).
- Generate opaque key + presigned `PutObjectCommand` with signed `ContentType` and `expiresIn: STORAGE_CONFIG.PRESIGN_PUT_TTL_S` (`300` seconds).
- Return `201 { upload_url, object_key, expires_in: 300 }` with header `Cache-Control: no-store`. Never log `upload_url` or store any URL.

### 2e. `POST /api/files/sign-read`
- Request schema (`z.strictObject`): `{ object_key: z.string().min(1) }`.
- Auth: `resolveServerActor(verifier, request)` (`401`/`403`); role must be in `APP_ROLES` (`customer`, `worker`, `society_admin`, `super_admin`).
- Verify canonical `object_key` format (invalid -> `404` or `400`).
- Inside `withActor(actor, ...)`: check owning row existence across all 5 RLS-protected tables (`jobs.before_photo_path`, `jobs.after_photo_path`, `price_revisions.photo_path`, `warranty_claims.claim_photo_path`, `disputes.evidence_paths @> jsonb_build_array(key)`, `job_messages.attachment_path`).
  - Notice: unassigned worker cannot read open `jobs` (`jobs_select_worker` RLS blocks it), Customer B cannot read Customer A's rows, Worker B cannot read Worker A's claim/revision/job rows.
- Issue presigned `GetObjectCommand` (`expiresIn: STORAGE_CONFIG.PRESIGN_GET_TTL_S` = `300` seconds).
- Return `200 { url, expires_in: 300 }` with header `Cache-Control: no-store`. Never log `url`.

---

## 3. Verification Tests

1. **Offline unit tests (`tests/unit/storage.test.ts`):**
   - `createR2Client` enforces `region: "auto"`, `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`, and `requestChecksumCalculation: "WHEN_REQUIRED"` / `responseChecksumValidation: "WHEN_REQUIRED"`.
   - Opaque key builder rejects path traversal / ignores client filenames and generates `jobs/{job_id}/{purpose}/{uuid}.{ext}`.
   - `getStorageEnv` validates all 4 `R2_*` vars without leaking secrets on failure, while `getRuntimeEnv` continues passing with `DATABASE_URL` alone.
   - `createPresignedUploadUrl` / `createPresignedReadUrl` pass `expiresIn: 300` and signed `ContentType`.
   - `verifyUploadedObject` accepts valid JPEG/PNG/WEBP within size limit, rejects wrong-job prefix (`422`, no delete on wrong job), missing object (`422`), disallowed `ContentType` (`422` + triggers `DeleteObjectCommand`), and oversized `ContentLength` (`422` + triggers `DeleteObjectCommand`).
   - Route handlers check `Cache-Control: no-store`, invalid MIME/size (`422`), unknown fields (`400`), and disallowed job state (`422`).
2. **PostgreSQL RLS integration tests (`tests/integration/files-api.test.ts`, `giggs_app_local`, `assertLocalDbUrl`):**
   - Customer A & assigned Worker A get `201 { upload_url, object_key, expires_in: 300 }` on valid states and `200 { url, expires_in: 300 }` on owned keys (`jobs.before_photo_path`, `jobs.after_photo_path`, `price_revisions.photo_path`, `warranty_claims.claim_photo_path`, `disputes.evidence_paths`, `job_messages.attachment_path`), with `Cache-Control: no-store`.
   - Customer B, unassigned/unrelated Worker B, and `society_admin` receive `403`/`404` when requesting presign (`403`) or sign-read (`403`/`404`) for another user's job photo.
   - `super_admin` (`O`) can sign-read across tenants per `SECURITY.md` (`R all`), while `POST /uploads/presign` denies `super_admin` (`403`, contract `C, W` only).

---

> **Waiting for your answers to Q1–Q6 and confirmation with the exact words: `APPROVED T07 PLAN`**
