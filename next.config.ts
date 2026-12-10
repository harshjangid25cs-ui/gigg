import type { NextConfig } from "next";
import { STATIC_SECURITY_HEADERS } from "./lib/security-headers";

const nextConfig: NextConfig = {
  async headers() {
    const hstsHeader =
      process.env.NODE_ENV === "production"
        ? [
            {
              key: "Strict-Transport-Security",
              value: "max-age=31536000; includeSubDomains",
            },
          ]
        : [];

    return [
      {
        source: "/:path*",
        headers: [...STATIC_SECURITY_HEADERS, ...hstsHeader],
      },
      {
        source: "/api/:path*",
        headers: [
          ...STATIC_SECURITY_HEADERS,
          ...hstsHeader,
          {
            key: "Content-Security-Policy",
            value: "default-src 'none'; frame-ancestors 'none'",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
