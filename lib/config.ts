export type NavItem = {
  id: string;
  label: "Home" | "Jobs" | "Drives" | "Messages" | "Profile";
  href: string;
  icon: "home" | "jobs" | "drives" | "messages" | "profile";
};

/**
 * Strict type constraint: navigation list is limited to exactly 5 items.
 */
export type NavConfig = readonly [NavItem, NavItem, NavItem, NavItem, NavItem];

export const NAV_ITEMS: NavConfig = [
  { id: "home", label: "Home", href: "/", icon: "home" },
  { id: "jobs", label: "Jobs", href: "/jobs", icon: "jobs" },
  { id: "drives", label: "Drives", href: "/drives", icon: "drives" },
  { id: "messages", label: "Messages", href: "/messages", icon: "messages" },
  { id: "profile", label: "Profile", href: "/profile", icon: "profile" },
] as const;

export const APP_CONFIG = {
  appName: "Giggs",
  tagline: "Trusted Home Services",
  maxNavItems: 5,
} as const;

export type WaveConfig = {
  radiusMeters: number;
  minRating: number;
  ttlSeconds: number;
};

/**
 * Shared dispatch & wave tunables per docs/ARCHITECTURE.md.
 * Provisional defaults (P-10) + 15-minute freshness window (D-07 / T05).
 */
export const DISPATCH_CONFIG = {
  freshnessWindowSeconds: 900,
  jobExpiryHours: 3,
  wave1: {
    radiusMeters: 3000,
    minRating: 4.0,
    ttlSeconds: 30,
  },
  wave2: {
    radiusMeters: 6000,
    minRating: 3.5,
    ttlSeconds: 60,
  },
  wave3Plus: {
    radiusMeters: 10000,
    minRating: 0,
    ttlSeconds: 60,
  },
} as const satisfies {
  freshnessWindowSeconds: number;
  jobExpiryHours: number;
  wave1: WaveConfig;
  wave2: WaveConfig;
  wave3Plus: WaveConfig;
};

export const UPLOAD_PURPOSES = [
  "before_photo",
  "after_photo",
  "revision_photo",
  "claim_photo",
  "dispute_evidence",
  "message_attachment",
] as const;

export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

export const ALLOWED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

export const MIME_TYPE_TO_EXT = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
} as const satisfies Record<AllowedImageMimeType, string>;

/**
 * Shared Cloudflare R2 storage tunables per docs/DECISIONS.md (P-21) & .agents/rules/storage.md.
 */
export const STORAGE_CONFIG = {
  presignPutTtlSeconds: 300,
  presignGetTtlSeconds: 300,
  uploadMaxBytes: 5_242_880, // 5 MiB
  allowedMimeTypes: ALLOWED_IMAGE_MIME_TYPES,
  purposes: UPLOAD_PURPOSES,
  mimeToExt: MIME_TYPE_TO_EXT,
} as const;

export const POLL_INTERVAL_MS = 3000;

export const ARRIVAL_OTP_CONFIG = {
  length: 4,
  maxAttempts: 5,
  lockoutSeconds: 900,
} as const;

export const LOGIN_OTP_CONFIG = {
  length: 6,
  ttlSeconds: 300,
  cooldownSeconds: 30,
  maxAttempts: 5,
  maxPerHour: 5,
  sessionTtlSeconds: 30 * 86400,
} as const;

/**
 * Shared money split and warranty tunables per docs/MONEY_FLOW.md & docs/DECISIONS.md (P-01, P-02).
 */
export const MONEY_CONFIG = {
  workerShareBps: 8000,
  warrantyHoldBps: 800,
  platformFeeBps: 1200,
  defaultSocietyCommissionBps: 200,
  warrantyHours: 48,
  bpsDenominator: 10_000,
  maxTotalPaise: 9_999_999_999, // numeric(10,2) max ₹9,99,99,999.99
} as const;

export const TERMINAL_JOB_STATUSES = [
  "closed",
  "expired",
  "cancelled_by_customer",
  "cancelled_by_worker",
] as const;
