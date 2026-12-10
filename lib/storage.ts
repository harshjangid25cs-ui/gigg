import crypto from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import * as z from "zod";
import { HttpApiError } from "@/lib/api/errors";
import {
  ALLOWED_IMAGE_MIME_TYPES,
  STORAGE_CONFIG,
  UPLOAD_PURPOSES,
  type AllowedImageMimeType,
  type UploadPurpose,
} from "@/lib/config";
import { getR2Region, getStorageEnv, type StorageEnv } from "@/lib/env";

/**
 * Strict key format per Guardrail 2 & .agents/rules/storage.md:
 * `jobs/{job_id}/{purpose}/{uuid}.{ext}` (lowercase UUIDs & jpg|png|webp only).
 */
export const CANONICAL_OBJECT_KEY_REGEX =
  /^jobs\/([0-9a-f-]{36})\/([a-z_]+)\/([0-9a-f-]{36})\.(jpg|png|webp)$/;

const uuidCheck = z.uuid();

export type ParsedObjectKey = {
  jobId: string;
  purpose: UploadPurpose;
  fileId: string;
  ext: "jpg" | "png" | "webp";
};

export type HeadObjectResult = {
  exists: boolean;
  contentType?: string;
  contentLength?: number;
};

export type StorageGateway = {
  presignPut(params: {
    objectKey: string;
    contentType: AllowedImageMimeType;
    expiresInSeconds?: number;
  }): Promise<string>;
  presignGet(params: {
    objectKey: string;
    expiresInSeconds?: number;
  }): Promise<string>;
  headObject(objectKey: string): Promise<HeadObjectResult>;
  getObjectPrefix?(objectKey: string, maxBytes?: number): Promise<Uint8Array | null>;
  deleteObject(objectKey: string): Promise<void>;
};

export function verifyImageMagicBytes(
  bytes: Uint8Array,
  contentType: AllowedImageMimeType
): boolean {
  if (contentType === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (contentType === "image/png") {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (contentType === "image/webp") {
    return (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

export function buildR2Endpoint(accountId: string): string {
  const trimmed = accountId.trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    throw new Error("Invalid R2_ACCOUNT_ID format");
  }
  return `https://${trimmed}.r2.cloudflarestorage.com`;
}

/**
 * Safety guard for local E2E storage tests (Guardrail 2):
 * Accepts strictly loopback `http://127.0.0.1:<port>` or `http://localhost:<port>` URLs.
 * Rejects any remote host, non-http scheme, or missing port immediately.
 */
export function assertLoopbackR2Endpoint(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid R2_ENDPOINT_OVERRIDE URL");
  }

  if (parsed.protocol !== "http:") {
    throw new Error(
      `Refusing R2_ENDPOINT_OVERRIDE with non-http protocol '${parsed.protocol}'; only http://127.0.0.1 or http://localhost is permitted`
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error(
      `Refusing non-loopback R2_ENDPOINT_OVERRIDE host '${host}'; only 127.0.0.1 or localhost is permitted`
    );
  }

  if (!parsed.port) {
    throw new Error(
      "Refusing R2_ENDPOINT_OVERRIDE without an explicit loopback port"
    );
  }

  return `${parsed.protocol}//${host}:${parsed.port}`;
}

export function normalizeS3Endpoint(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid R2_ENDPOINT URL");
  }

  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(
      `Refusing R2_ENDPOINT with non-https protocol '${parsed.protocol}'`
    );
  }

  return parsed.origin;
}

/**
 * Configures AWS SDK v3 S3Client for Cloudflare R2, Backblaze B2, or S3-compatible endpoints:
 * - region: `getR2Region(env)` (defaults to `"auto"`)
 * - endpoint: loopback-validated `R2_ENDPOINT_OVERRIDE`, normalized `R2_ENDPOINT`, or `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`
 * - forcePathStyle: `true` whenever `R2_ENDPOINT` or `R2_ENDPOINT_OVERRIDE` is configured so presigned PUT/GET/HEAD URLs stay on the exact endpoint origin
 * - Checksums set to WHEN_REQUIRED so SDK does not inject unsupported CRC32 headers into presigned URLs
 */
export function createR2Client(env: StorageEnv = getStorageEnv()): S3Client {
  const overrideEndpoint = env.R2_ENDPOINT_OVERRIDE
    ? assertLoopbackR2Endpoint(env.R2_ENDPOINT_OVERRIDE)
    : null;
  const customEndpoint =
    !overrideEndpoint && env.R2_ENDPOINT
      ? normalizeS3Endpoint(env.R2_ENDPOINT)
      : null;

  const endpoint =
    overrideEndpoint ??
    customEndpoint ??
    buildR2Endpoint(env.R2_ACCOUNT_ID ?? "");

  return new S3Client({
    region: getR2Region(env),
    endpoint,
    ...(overrideEndpoint || customEndpoint ? { forcePathStyle: true } : {}),
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

export function normalizeMimeType(rawContentType: string | undefined): string {
  if (!rawContentType) return "";
  return rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
}

export function isAllowedImageMimeType(
  value: string
): value is AllowedImageMimeType {
  return (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

export function isUploadPurpose(value: string): value is UploadPurpose {
  return (UPLOAD_PURPOSES as readonly string[]).includes(value);
}

/**
 * Parses and validates an opaque object key against the canonical schema.
 * Rejects path traversal, arbitrary prefixes, uppercase/non-UUID segments, and invalid extensions.
 */
export function parseCanonicalObjectKey(key: string): ParsedObjectKey | null {
  if (key.includes("..") || key.includes("\\")) {
    return null;
  }

  const match = CANONICAL_OBJECT_KEY_REGEX.exec(key);
  if (!match) {
    return null;
  }

  const [, jobId, purpose, fileId, ext] = match;
  if (!jobId || !purpose || !fileId || !ext) {
    return null;
  }
  if (
    !uuidCheck.safeParse(jobId).success ||
    !uuidCheck.safeParse(fileId).success ||
    !isUploadPurpose(purpose)
  ) {
    return null;
  }

  return {
    jobId,
    purpose,
    fileId,
    ext: ext as "jpg" | "png" | "webp",
  };
}

/**
 * Generates an opaque server-owned object key (`jobs/{job_id}/{purpose}/{uuid}.{ext}`).
 * Client filenames or paths are never accepted.
 */
export function generateObjectKey(
  jobId: string,
  purpose: UploadPurpose,
  contentType: AllowedImageMimeType
): string {
  const parsedJobId = uuidCheck.parse(jobId);
  const ext = STORAGE_CONFIG.mimeToExt[contentType];
  return `jobs/${parsedJobId}/${purpose}/${crypto.randomUUID()}.${ext}`;
}

export function createR2StorageGateway(
  envSource?: Record<string, string | undefined>
): StorageGateway {
  let cachedEnv: StorageEnv | null = null;
  let cachedClient: S3Client | null = null;

  const ensureClient = () => {
    if (!cachedEnv || !cachedClient) {
      cachedEnv = getStorageEnv(envSource);
      cachedClient = createR2Client(cachedEnv);
    }
    return { env: cachedEnv, client: cachedClient };
  };

  return {
    async presignPut({
      objectKey,
      contentType,
      expiresInSeconds = STORAGE_CONFIG.presignPutTtlSeconds,
    }) {
      const { env, client } = ensureClient();
      const command = new PutObjectCommand({
        Bucket: env.R2_BUCKET_NAME,
        Key: objectKey,
        ContentType: contentType,
      });
      return getSignedUrl(client, command, { expiresIn: expiresInSeconds });
    },

    async presignGet({
      objectKey,
      expiresInSeconds = STORAGE_CONFIG.presignGetTtlSeconds,
    }) {
      const { env, client } = ensureClient();
      const command = new GetObjectCommand({
        Bucket: env.R2_BUCKET_NAME,
        Key: objectKey,
      });
      return getSignedUrl(client, command, { expiresIn: expiresInSeconds });
    },

    async headObject(objectKey) {
      const { env, client } = ensureClient();
      try {
        const res = await client.send(
          new HeadObjectCommand({
            Bucket: env.R2_BUCKET_NAME,
            Key: objectKey,
          })
        );
        return {
          exists: true,
          contentType: res.ContentType,
          contentLength: res.ContentLength,
        };
      } catch (err) {
        if (typeof err === "object" && err !== null) {
          const awsErr = err as {
            name?: unknown;
            $metadata?: { httpStatusCode?: unknown };
          };
          if (
            awsErr.name === "NotFound" ||
            awsErr.name === "NoSuchKey" ||
            awsErr.$metadata?.httpStatusCode === 404
          ) {
            return { exists: false };
          }
        }
        throw err;
      }
    },

    async deleteObject(objectKey) {
      const { env, client } = ensureClient();
      await client.send(
        new DeleteObjectCommand({
          Bucket: env.R2_BUCKET_NAME,
          Key: objectKey,
        })
      );
    },

    async getObjectPrefix(objectKey, maxBytes = 16) {
      const { env, client } = ensureClient();
      try {
        const res = await client.send(
          new GetObjectCommand({
            Bucket: env.R2_BUCKET_NAME,
            Key: objectKey,
            Range: `bytes=0-${Math.max(15, maxBytes - 1)}`,
          })
        );
        if (!res.Body) {
          return null;
        }
        const bytes = await res.Body.transformToByteArray();
        return bytes.slice(0, maxBytes);
      } catch {
        return null;
      }
    },
  };
}

/**
 * Verifies an uploaded R2 object via HEAD before saving its key to Postgres
 * (per .agents/rules/storage.md line 9):
 * 1. Canonical format + prefix matches `expectedJobId` (and optional `expectedPurpose`).
 * 2. Object exists in R2.
 * 3. Normalized `ContentType` is in `ALLOWED_IMAGE_MIME_TYPES`.
 * 4. `ContentLength` > 0 and <= `STORAGE_CONFIG.uploadMaxBytes`.
 * If the object exists in R2 but fails type or size checks, deletes the invalid object before throwing 422.
 */
export async function verifyUploadedObject(params: {
  objectKey: string;
  expectedJobId: string;
  expectedPurpose?: UploadPurpose;
  storage: StorageGateway;
}): Promise<{
  objectKey: string;
  contentType: AllowedImageMimeType;
  contentLength: number;
}> {
  const parsed = parseCanonicalObjectKey(params.objectKey);
  if (
    !parsed ||
    parsed.jobId !== params.expectedJobId ||
    (params.expectedPurpose && parsed.purpose !== params.expectedPurpose)
  ) {
    throw new HttpApiError(
      422,
      "rule_violation",
      "Object key does not match expected job prefix"
    );
  }

  const head = await params.storage.headObject(params.objectKey);
  if (!head.exists) {
    throw new HttpApiError(
      422,
      "rule_violation",
      "Uploaded file was not found in storage"
    );
  }

  const normalizedType = normalizeMimeType(head.contentType);
  const contentLength = head.contentLength;

  if (!isAllowedImageMimeType(normalizedType)) {
    await params.storage.deleteObject(params.objectKey).catch(() => {});
    throw new HttpApiError(
      422,
      "rule_violation",
      "Uploaded file has a disallowed content type"
    );
  }

  if (
    typeof contentLength !== "number" ||
    !Number.isFinite(contentLength) ||
    contentLength <= 0 ||
    contentLength > STORAGE_CONFIG.uploadMaxBytes
  ) {
    await params.storage.deleteObject(params.objectKey).catch(() => {});
    throw new HttpApiError(
      422,
      "rule_violation",
      "Uploaded file size exceeds maximum allowed bytes"
    );
  }

  if (params.storage.getObjectPrefix) {
    const prefix = await params.storage.getObjectPrefix(params.objectKey, 16);
    if (!prefix || !verifyImageMagicBytes(prefix, normalizedType)) {
      await params.storage.deleteObject(params.objectKey).catch(() => {});
      throw new HttpApiError(
        422,
        "rule_violation",
        "Uploaded file signature does not match declared image content type"
      );
    }
  }

  return {
    objectKey: params.objectKey,
    contentType: normalizedType,
    contentLength,
  };
}
