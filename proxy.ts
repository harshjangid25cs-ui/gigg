import { NextRequest, NextResponse } from "next/server";
import { buildDocumentCsp, STATIC_SECURITY_HEADERS } from "@/lib/security-headers";

function isHttpsRequest(request: NextRequest): boolean {
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const host = request.headers.get("host") ?? request.nextUrl.hostname;
  const isLoopback =
    host.startsWith("127.0.0.1") ||
    host.startsWith("localhost") ||
    host.startsWith("[::1]");

  if (isLoopback) {
    return false;
  }

  return (
    forwardedProto === "https" || request.nextUrl.protocol === "https:"
  );
}

export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const isDev = process.env.NODE_ENV === "development";
  const isHttps = isHttpsRequest(request);

  const csp = buildDocumentCsp({
    nonce,
    isDev,
    isHttps,
    envSource: process.env,
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  response.headers.set("Content-Security-Policy", csp);
  for (const h of STATIC_SECURITY_HEADERS) {
    response.headers.set(h.key, h.value);
  }
  if (isHttps && process.env.NODE_ENV === "production") {
    response.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains"
    );
  }

  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
