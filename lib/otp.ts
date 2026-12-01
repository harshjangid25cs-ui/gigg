import crypto from "node:crypto";
import { ARRIVAL_OTP_CONFIG } from "@/lib/config";

const ARRIVAL_OTP_DOMAIN = "giggs:arrival-otp:v1";
const OTP_MODULO = 10 ** ARRIVAL_OTP_CONFIG.length;
const DUMMY_SHA256_BYTES = Buffer.alloc(32, 0);

/**
 * Derives a deterministic 4-digit arrival OTP bound strictly to `(jobId, claimSeq)`
 * using HMAC-SHA256 with explicit domain separation (`giggs:arrival-otp:v1`).
 * Never stored as plaintext in Postgres; only its SHA-256 hash is stored on `jobs.arrival_otp_hash`.
 */
export function deriveArrivalOtp(params: {
  jobId: string;
  claimSeq: number;
  secret: string;
}): string {
  if (!params.secret || params.secret.length < 32) {
    throw new Error("Arrival OTP derivation secret must be at least 32 characters");
  }
  if (!Number.isInteger(params.claimSeq) || params.claimSeq < 1) {
    throw new Error("claimSeq must be a positive integer");
  }

  const mac = crypto
    .createHmac("sha256", params.secret)
    .update(`${ARRIVAL_OTP_DOMAIN}:${params.jobId}:${params.claimSeq}`, "utf8")
    .digest();

  const codeInt = mac.readUInt32BE(0) % OTP_MODULO;
  return codeInt.toString(10).padStart(ARRIVAL_OTP_CONFIG.length, "0");
}

/**
 * Computes lowercase 64-char SHA-256 hex digest matching `encode(digest(otp, 'sha256'), 'hex')`.
 */
export function hashArrivalOtpSha256(otp: string): string {
  return crypto.createHash("sha256").update(otp, "utf8").digest("hex");
}

/**
 * Verifies a worker-submitted 4-digit OTP against the stored `jobs.arrival_otp_hash`
 * using `crypto.timingSafeEqual` on fixed 32-byte SHA-256 buffers.
 */
export function verifyArrivalOtpHash(
  submittedOtp: string,
  storedHashHex: string | null | undefined
): boolean {
  if (!/^\d{4}$/.test(submittedOtp)) {
    return false;
  }

  const candidateDigest = crypto
    .createHash("sha256")
    .update(submittedOtp, "utf8")
    .digest();

  const isHex64 =
    typeof storedHashHex === "string" && /^[0-9a-fA-F]{64}$/.test(storedHashHex);
  const targetDigest = isHex64
    ? Buffer.from(storedHashHex, "hex")
    : DUMMY_SHA256_BYTES;

  const equal = crypto.timingSafeEqual(candidateDigest, targetDigest);
  return isHex64 && equal;
}
