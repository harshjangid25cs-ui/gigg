import { describe, expect, it, vi } from "vitest";
import { S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { STORAGE_CONFIG } from "@/lib/config";
import { getR2Region, getRuntimeEnv, getStorageEnv } from "@/lib/env";
import {
  buildR2Endpoint,
  createR2Client,
  createR2StorageGateway,
  generateObjectKey,
  parseCanonicalObjectKey,
  verifyUploadedObject,
  type StorageGateway,
} from "@/lib/storage";
import { createPresignUploadHandler } from "@/lib/api/handlers/uploads";
import { createSignReadHandler } from "@/lib/api/handlers/files";

vi.mock("@aws-sdk/s3-request-presigner", () => ({
  getSignedUrl: vi.fn(async (_client: unknown, command: { input: { Key?: string } }) => {
    return `https://mock-r2-signed.example/${command.input.Key ?? "obj"}?X-Amz-Expires=300`;
  }),
}));

const VALID_STORAGE_ENV = {
  R2_ACCOUNT_ID: "acct123abc",
  R2_ACCESS_KEY_ID: "ak_test_only",
  R2_SECRET_ACCESS_KEY: "sk_test_only_secret",
  R2_BUCKET_NAME: "giggs-test-private",
};

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_JOB_ID = "22222222-2222-4222-8222-222222222222";
const FILE_UUID = "33333333-3333-4333-8333-333333333333";

function makeMockStorage(overrides: Partial<StorageGateway> = {}): StorageGateway {
  return {
    presignPut: vi.fn(async ({ objectKey }) => `https://r2.example.put/${objectKey}`),
    presignGet: vi.fn(async ({ objectKey }) => `https://r2.example.get/${objectKey}`),
    headObject: vi.fn(async () => ({
      exists: true,
      contentType: "image/jpeg",
      contentLength: 1024,
    })),
    deleteObject: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("T07 R2 Storage Unit Tests", () => {
  it("getStorageEnv validates R2 credentials without leaking secrets and leaves getRuntimeEnv minimal", () => {
    const storageEnv = getStorageEnv(VALID_STORAGE_ENV);
    expect(storageEnv.R2_BUCKET_NAME).toBe("giggs-test-private");

    const runtimeEnv = getRuntimeEnv({
      DATABASE_URL: "postgres://giggs_app_local:pw@localhost:5433/giggs_dev",
    });
    expect(runtimeEnv.DATABASE_URL).toContain("localhost:5433");

    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() =>
        getStorageEnv({
          ...VALID_STORAGE_ENV,
          R2_SECRET_ACCESS_KEY: "",
        })
      ).toThrow("Invalid environment variables");
      const logged = spy.mock.calls.map((c) => c.join(" ")).join(" ");
      expect(logged).not.toContain("ak_test_only");
    } finally {
      spy.mockRestore();
    }
  });

  it("configures S3Client with R2 endpoint, region auto, and WHEN_REQUIRED checksums", async () => {
    expect(buildR2Endpoint("acct123abc")).toBe(
      "https://acct123abc.r2.cloudflarestorage.com"
    );
    expect(() => buildR2Endpoint("bad.domain/evil")).toThrow();

    const client = createR2Client(VALID_STORAGE_ENV);
    expect(client).toBeInstanceOf(S3Client);
    expect(await client.config.region()).toBe("auto");
    const resolvedEndpoint = await client.config.endpoint?.();
    expect(resolvedEndpoint?.hostname).toBe(
      "acct123abc.r2.cloudflarestorage.com"
    );
    expect(await client.config.requestChecksumCalculation()).toBe(
      "WHEN_REQUIRED"
    );
    expect(await client.config.responseChecksumValidation()).toBe(
      "WHEN_REQUIRED"
    );

    expect(getR2Region({})).toBe("auto");
    expect(getR2Region({ R2_REGION: "us-west-004" })).toBe("us-west-004");

    const b2Env = getStorageEnv({
      R2_ENDPOINT: "https://s3.us-west-004.backblazeb2.com",
      R2_REGION: "us-west-004",
      R2_ACCESS_KEY_ID: "b2_key_id",
      R2_SECRET_ACCESS_KEY: "b2_app_key",
      R2_BUCKET_NAME: "giggs-b2-private",
    });
    const b2Client = createR2Client(b2Env);
    expect(b2Client.config.forcePathStyle).toBe(true);
    expect(await b2Client.config.region()).toBe("us-west-004");
    const b2Resolved = await b2Client.config.endpoint?.();
    expect(b2Resolved?.hostname).toBe("s3.us-west-004.backblazeb2.com");
  });

  it("passes ContentType in PutObjectCommand and 300s expiry to getSignedUrl", async () => {
    const gateway = createR2StorageGateway(VALID_STORAGE_ENV);
    const key = `jobs/${JOB_ID}/after_photo/${FILE_UUID}.jpg`;

    const putUrl = await gateway.presignPut({
      objectKey: key,
      contentType: "image/jpeg",
    });
    expect(putUrl).toContain(key);
    expect(getSignedUrl).toHaveBeenCalledWith(
      expect.any(S3Client),
      expect.objectContaining({
        input: expect.objectContaining({
          Bucket: "giggs-test-private",
          Key: key,
          ContentType: "image/jpeg",
        }),
      }),
      { expiresIn: 300 }
    );

    const getUrl = await gateway.presignGet({ objectKey: key });
    expect(getUrl).toContain(key);
    expect(getSignedUrl).toHaveBeenLastCalledWith(
      expect.any(S3Client),
      expect.objectContaining({
        input: expect.objectContaining({
          Bucket: "giggs-test-private",
          Key: key,
        }),
      }),
      { expiresIn: 300 }
    );
  });

  it("generates opaque keys and strictly rejects traversal/malformed keys", () => {
    const key = generateObjectKey(JOB_ID, "before_photo", "image/webp");
    expect(key).toMatch(
      new RegExp(`^jobs/${JOB_ID}/before_photo/[0-9a-f-]{36}\\.webp$`)
    );

    expect(parseCanonicalObjectKey(key)).toMatchObject({
      jobId: JOB_ID,
      purpose: "before_photo",
      ext: "webp",
    });

    expect(parseCanonicalObjectKey(`jobs/${JOB_ID}/../secret.jpg`)).toBeNull();
    expect(parseCanonicalObjectKey(`jobs/${JOB_ID}/after_photo/not-a-uuid.jpg`)).toBeNull();
    expect(parseCanonicalObjectKey(`jobs/${JOB_ID}/unknown_purpose/${FILE_UUID}.jpg`)).toBeNull();
    expect(parseCanonicalObjectKey(`jobs/${JOB_ID}/after_photo/${FILE_UUID}.svg`)).toBeNull();
    expect(parseCanonicalObjectKey(`https://evil.com/jobs/${JOB_ID}/after_photo/${FILE_UUID}.jpg`)).toBeNull();
  });

  it("verifyUploadedObject validates prefix, existence, MIME, size and deletes invalid objects", async () => {
    const validKey = `jobs/${JOB_ID}/after_photo/${FILE_UUID}.png`;

    // 1. Valid object
    const validStorage = makeMockStorage({
      headObject: vi.fn(async () => ({
        exists: true,
        contentType: "image/png; charset=binary",
        contentLength: 2048,
      })),
    });
    const verified = await verifyUploadedObject({
      objectKey: validKey,
      expectedJobId: JOB_ID,
      expectedPurpose: "after_photo",
      storage: validStorage,
    });
    expect(verified).toEqual({
      objectKey: validKey,
      contentType: "image/png",
      contentLength: 2048,
    });
    expect(validStorage.deleteObject).not.toHaveBeenCalled();

    // 2. Wrong-job prefix -> 422 without deleting the other job's object
    const wrongJobKey = `jobs/${OTHER_JOB_ID}/after_photo/${FILE_UUID}.png`;
    await expect(
      verifyUploadedObject({
        objectKey: wrongJobKey,
        expectedJobId: JOB_ID,
        storage: validStorage,
      })
    ).rejects.toMatchObject({ status: 422, code: "rule_violation" });
    expect(validStorage.deleteObject).not.toHaveBeenCalled();

    // 3. Missing object -> 422
    const missingStorage = makeMockStorage({
      headObject: vi.fn(async () => ({ exists: false })),
    });
    await expect(
      verifyUploadedObject({
        objectKey: validKey,
        expectedJobId: JOB_ID,
        storage: missingStorage,
      })
    ).rejects.toMatchObject({ status: 422, code: "rule_violation" });

    // 4. Disallowed content type -> 422 + DeleteObjectCommand cleanup
    const badMimeStorage = makeMockStorage({
      headObject: vi.fn(async () => ({
        exists: true,
        contentType: "application/pdf",
        contentLength: 1024,
      })),
    });
    await expect(
      verifyUploadedObject({
        objectKey: validKey,
        expectedJobId: JOB_ID,
        storage: badMimeStorage,
      })
    ).rejects.toMatchObject({ status: 422, code: "rule_violation" });
    expect(badMimeStorage.deleteObject).toHaveBeenCalledWith(validKey);

    // 5. Oversized object -> 422 + DeleteObjectCommand cleanup
    const oversizedStorage = makeMockStorage({
      headObject: vi.fn(async () => ({
        exists: true,
        contentType: "image/jpeg",
        contentLength: STORAGE_CONFIG.uploadMaxBytes + 1,
      })),
    });
    await expect(
      verifyUploadedObject({
        objectKey: validKey,
        expectedJobId: JOB_ID,
        storage: oversizedStorage,
      })
    ).rejects.toMatchObject({ status: 422, code: "rule_violation" });
    expect(oversizedStorage.deleteObject).toHaveBeenCalledWith(validKey);
  });

  it("POST /api/uploads/presign rejects wrong MIME type (422), oversize (422), and unknown fields (400)", async () => {
    const storage = makeMockStorage();
    const handler = createPresignUploadHandler({
      verifier: {
        async verifySession() {
          return {
            userId: "44444444-4444-4444-8444-444444444444",
            role: "customer",
          };
        },
      },
      storage,
    });

    const badMime = await handler(
      new Request("http://localhost/api/uploads/presign", {
        method: "POST",
        body: JSON.stringify({
          job_id: JOB_ID,
          purpose: "before_photo",
          content_type: "application/pdf",
          size: 1024,
        }),
      })
    );
    expect(badMime.status).toBe(422);
    expect(badMime.headers.get("cache-control")).toBe("no-store");

    const oversized = await handler(
      new Request("http://localhost/api/uploads/presign", {
        method: "POST",
        body: JSON.stringify({
          job_id: JOB_ID,
          purpose: "before_photo",
          content_type: "image/jpeg",
          size: STORAGE_CONFIG.uploadMaxBytes + 1,
        }),
      })
    );
    expect(oversized.status).toBe(422);

    const extraField = await handler(
      new Request("http://localhost/api/uploads/presign", {
        method: "POST",
        body: JSON.stringify({
          job_id: JOB_ID,
          purpose: "before_photo",
          content_type: "image/jpeg",
          size: 1024,
          filename: "../../etc/passwd",
        }),
      })
    );
    expect(extraField.status).toBe(400);
    expect(storage.presignPut).not.toHaveBeenCalled();
  });

  it("POST /api/files/sign-read rejects malformed/traversal keys with 400 before querying Postgres", async () => {
    const storage = makeMockStorage();
    const handler = createSignReadHandler({
      verifier: {
        async verifySession() {
          return {
            userId: "44444444-4444-4444-8444-444444444444",
            role: "customer",
          };
        },
      },
      storage,
    });

    const traversal = await handler(
      new Request("http://localhost/api/files/sign-read", {
        method: "POST",
        body: JSON.stringify({
          object_key: `jobs/${JOB_ID}/../../secret.jpg`,
        }),
      })
    );
    expect(traversal.status).toBe(400);
    expect(traversal.headers.get("cache-control")).toBe("no-store");
    expect(storage.presignGet).not.toHaveBeenCalled();
  });
});
