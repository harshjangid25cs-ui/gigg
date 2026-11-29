# Storage rules (Cloudflare R2)

- The bucket is private. No public access and no public custom domain for job content.
- Object keys: `jobs/{job_id}/{purpose}/{uuid}.{ext}`. Purposes: `before_photo`, `after_photo`, `revision_photo`, `claim_photo`, `dispute_evidence`, `message_attachment`. Tables store the key only, never a URL.
- Use the AWS SDK v3 S3 client with endpoint `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` and region `auto`. Presigned URLs only work on that S3 API domain, not on a custom domain.
- Upload: the server issues a presigned PUT with the Content-Type signed, expiry from config `PRESIGN_PUT_TTL_S` (default 300). Download: the server issues a presigned GET only after checking the caller can read the row that owns the key, expiry from config `PRESIGN_GET_TTL_S` (default 300).
- A presigned URL is a bearer token. Never log it, store it, or put it in a table.
- The presign endpoint works only for a job the caller takes part in, in a state where that upload is allowed, with a content type in the allowlist (`image/jpeg`, `image/png`, `image/webp`).
- Before a key is saved to any row, the server checks the object with HEAD: it exists, the key prefix matches the job, the content type is allowed, and the size is at most `UPLOAD_MAX_BYTES`. Otherwise reject the save and delete the object.
- Browser upload and download need a CORS rule on the bucket for the app origin with only the methods used (PUT, GET). Document the rule in `docs/ARCHITECTURE.md`; do not widen it.
- R2 credentials are an API token scoped to this one bucket, held only in server environment variables.
- Retention: the daily job deletes objects past the retention window and clears the stored keys in the same run.
