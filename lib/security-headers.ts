export function resolveR2CspOrigins(
  envSource: Record<string, string | undefined> = process.env
): string[] {
  const origins = new Set<string>();

  const override = envSource.R2_ENDPOINT_OVERRIDE?.trim();
  if (override) {
    try {
      const parsed = new URL(override);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore invalid override URL when constructing CSP allowlist
    }
  }

  const endpoint = envSource.R2_ENDPOINT?.trim();
  if (endpoint) {
    try {
      const parsed = new URL(endpoint);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore invalid endpoint URL when constructing CSP allowlist
    }
  }

  const accountId = envSource.R2_ACCOUNT_ID?.trim();
  if (accountId && /^[a-zA-Z0-9_-]+$/.test(accountId)) {
    origins.add(`https://${accountId}.r2.cloudflarestorage.com`);
  } else if (origins.size === 0) {
    origins.add("https://*.r2.cloudflarestorage.com");
  }

  return Array.from(origins);
}

export function isRazorpayCheckoutConfigured(
  envSource: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(
    envSource.NEXT_PUBLIC_RAZORPAY_KEY_ID?.trim() &&
      envSource.RAZORPAY_KEY_ID?.trim() &&
      envSource.RAZORPAY_KEY_SECRET?.trim()
  );
}

export function buildDocumentCsp(params: {
  nonce: string;
  isDev: boolean;
  isHttps?: boolean;
  envSource?: Record<string, string | undefined>;
}): string {
  const envSource = params.envSource ?? process.env;
  const r2Origins = resolveR2CspOrigins(envSource).join(" ");
  const razorpayEnabled = isRazorpayCheckoutConfigured(envSource);

  const scriptSrc = [
    "'self'",
    `'nonce-${params.nonce}'`,
    "'strict-dynamic'",
    ...(params.isDev ? ["'unsafe-eval'"] : []),
    ...(razorpayEnabled ? ["https://checkout.razorpay.com"] : []),
  ].join(" ");

  const connectSrc = [
    "'self'",
    r2Origins,
    ...(razorpayEnabled
      ? ["https://api.razorpay.com", "https://checkout.razorpay.com", "https://lumberjack.razorpay.com"]
      : []),
  ].join(" ");

  const frameSrc = razorpayEnabled ? "https://api.razorpay.com https://checkout.razorpay.com" : "'none'";

  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: ${r2Origins}`,
    "font-src 'self' data:",
    `connect-src ${connectSrc}`,
    `frame-src ${frameSrc}`,
    ...(params.isHttps ? ["upgrade-insecure-requests"] : []),
  ];

  return directives.join("; ");
}

export const STATIC_SECURITY_HEADERS: Array<{ key: string; value: string }> = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(self)",
  },
  { key: "X-Frame-Options", value: "DENY" },
];
