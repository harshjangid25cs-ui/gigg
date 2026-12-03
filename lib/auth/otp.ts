import crypto from "node:crypto";
import { LOGIN_OTP_CONFIG } from "@/lib/config";
export {
  maskIndianPhone,
  normalizeIndianPhone,
  type NormalizedIndianPhone,
} from "@/lib/auth/phone";

const LOGIN_OTP_DOMAIN = "giggs:login-otp:v1";

/**
 * Generates a cryptographically random 6-digit login OTP.
 */
export function generateLoginOtp(): string {
  const min = 10 ** (LOGIN_OTP_CONFIG.length - 1);
  const max = 10 ** LOGIN_OTP_CONFIG.length;
  return crypto.randomInt(min, max).toString(10);
}

/**
 * Computes a domain-separated HMAC-SHA256 digest bound to `(phoneE164, code)`.
 * Fails closed whenever `secret` is missing or shorter than 32 characters.
 */
export function hashLoginOtp(params: {
  phoneE164: string;
  code: string;
  secret: string;
}): string {
  if (!params.secret || params.secret.length < 32) {
    throw new Error("OTP HMAC secret must be at least 32 characters");
  }
  if (!/^\+91[6-9]\d{9}$/.test(params.phoneE164)) {
    throw new Error("Valid Indian E.164 phone is required");
  }
  if (!/^\d{6}$/.test(params.code)) {
    throw new Error("OTP must be 6 numeric digits");
  }

  return crypto
    .createHmac("sha256", params.secret)
    .update(`${LOGIN_OTP_DOMAIN}:${params.phoneE164}:${params.code}`, "utf8")
    .digest("hex");
}
