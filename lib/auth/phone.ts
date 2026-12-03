const INDIAN_10_DIGITS_RE = /^[6-9]\d{9}$/;

export type NormalizedIndianPhone = {
  phoneDigits10: string;
  phoneE164: string;
};

/**
 * Normalizes Indian mobile inputs (`9876543210`, `919876543210`, `+919876543210`)
 * strictly without silently truncating oversized numbers.
 */
export function normalizeIndianPhone(raw: unknown): NormalizedIndianPhone | null {
  if (typeof raw !== "string") {
    return null;
  }

  const compact = raw.trim().replace(/[\s\-()]/g, "");
  let digits10 = "";

  if (INDIAN_10_DIGITS_RE.test(compact)) {
    digits10 = compact;
  } else if (/^\+91[6-9]\d{9}$/.test(compact)) {
    digits10 = compact.slice(3);
  } else if (/^91[6-9]\d{9}$/.test(compact)) {
    digits10 = compact.slice(2);
  } else {
    return null;
  }

  return {
    phoneDigits10: digits10,
    phoneE164: `+91${digits10}`,
  };
}

/**
 * Masks an Indian phone number (`+91 ••••• ••210`) for UI display without leaking full PII.
 */
export function maskIndianPhone(phone: string): string {
  const normalized = normalizeIndianPhone(phone);
  if (!normalized) {
    return "+91 ••••• •••••";
  }
  const last3 = normalized.phoneDigits10.slice(-3);
  return `+91 ••••• ••${last3}`;
}
