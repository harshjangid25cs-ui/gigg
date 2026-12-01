import crypto from "node:crypto";
import { UnauthenticatedError } from "@/lib/auth";
import { getCronEnv } from "@/lib/env";

function sha256Digest(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time Bearer token comparison for `/api/internal/tick`.
 * Both values are hashed to fixed 32-byte SHA-256 digests before `timingSafeEqual`
 * so length mismatches never throw `RangeError` or leak secret length.
 */
export function verifyCronBearerToken(
  request: Request,
  expectedSecret: string
): boolean {
  if (!expectedSecret) {
    return false;
  }

  const authHeader = request.headers.get("authorization");
  if (!authHeader) {
    return false;
  }

  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match || !match[1]) {
    return false;
  }

  const providedToken = match[1].trim();
  if (providedToken.length === 0) {
    return false;
  }

  const providedHash = sha256Digest(providedToken);
  const expectedHash = sha256Digest(expectedSecret);
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

export function assertCronAuthorized(
  request: Request,
  envSource: Record<string, string | undefined> = process.env
): void {
  let secret: string;
  try {
    secret = getCronEnv(envSource).CRON_SECRET;
  } catch {
    throw new UnauthenticatedError("Cron secret is not configured");
  }

  if (!verifyCronBearerToken(request, secret)) {
    throw new UnauthenticatedError("Invalid or missing cron authorization");
  }
}
