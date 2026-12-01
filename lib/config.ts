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
