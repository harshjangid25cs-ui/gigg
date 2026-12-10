import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WhatsAppLink } from "./whatsapp.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function loadWorkerEnvFiles() {
  if (!process.loadEnvFile) return;
  const candidateFiles = [
    path.resolve(__dirname, "../.env"),
    path.resolve(__dirname, "../.env.local"),
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), ".env.local"),
    path.resolve(__dirname, "../../.env"),
    path.resolve(__dirname, "../../.env.local"),
  ];
  for (const envPath of candidateFiles) {
    if (fs.existsSync(envPath)) {
      try {
        process.loadEnvFile(envPath);
      } catch {
        // Ignore unreadable optional env files
      }
    }
  }
}

export function verifyBearerSecret(authHeader, expectedSecret) {
  if (typeof expectedSecret !== "string" || expectedSecret.length < 32) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader || "");
  if (!match) return false;
  const providedHash = crypto
    .createHash("sha256")
    .update(match[1].trim(), "utf8")
    .digest();
  const expectedHash = crypto
    .createHash("sha256")
    .update(expectedSecret, "utf8")
    .digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

const MAX_BODY_BYTES = 16_384;

class BadJsonError extends Error {
  constructor(message) {
    super(message);
    this.name = "BadJsonError";
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(new BadJsonError("Body too large"));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new BadJsonError("Bad JSON payload"));
      }
    });
    req.on("error", reject);
  });
}

const ROUTE_RATE_LIMITS = {
  "/link/qr": { limit: 10, windowMs: 60_000 },
  "/link/pairing-code": { limit: 10, windowMs: 60_000 },
  "/send": { limit: 60, windowMs: 60_000 },
};

const rateBuckets = new Map();

export function resetWorkerRateLimits() {
  rateBuckets.clear();
}

function checkInProcessRateLimit(key, limit, windowMs, nowMs = Date.now()) {
  const existing = rateBuckets.get(key);
  if (!existing || nowMs >= existing.windowStartedAt + windowMs) {
    rateBuckets.set(key, { windowStartedAt: nowMs, count: 1 });
    return { allowed: true, retryAfterSeconds: 0 };
  }
  if (existing.count >= limit) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((existing.windowStartedAt + windowMs - nowMs) / 1000)
    );
    return { allowed: false, retryAfterSeconds };
  }
  existing.count += 1;
  return { allowed: true, retryAfterSeconds: 0 };
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

export async function handleWorkerRequest(req, res, { wa, secret }) {
  try {
    const { pathname } = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        worker: "online",
        status: wa.state().status,
        timestamp: new Date().toISOString(),
      });
    }

    if (!verifyBearerSecret(req.headers.authorization, secret)) {
      return sendJson(res, 401, {
        error: "Unauthorized: invalid or missing bearer token",
      });
    }

    if (req.method === "POST") {
      const rule = ROUTE_RATE_LIMITS[pathname];
      if (rule) {
        const rl = checkInProcessRateLimit(pathname, rule.limit, rule.windowMs);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { error: "rate_limited" },
            { "retry-after": String(rl.retryAfterSeconds) }
          );
        }
      }
    }

    if (req.method === "GET" && pathname === "/status") {
      return sendJson(res, 200, wa.state());
    }

    if (req.method === "POST" && pathname === "/link/qr") {
      const body = await readJsonBody(req).catch(() => ({}));
      const qrDataUrl = await wa.linkWithQr(Boolean(body.forceNew));
      return sendJson(res, 200, {
        ok: true,
        ...wa.state(),
        qrDataUrl,
      });
    }

    if (req.method === "POST" && pathname === "/link/pairing-code") {
      const body = await readJsonBody(req);
      if (!body.phone) {
        return sendJson(res, 400, {
          error: "`phone` is required for pairing code",
        });
      }
      const code = await wa.linkWithPairingCode(body.phone);
      return sendJson(res, 200, {
        ok: true,
        code,
        ...wa.state(),
      });
    }

    if (req.method === "POST" && pathname === "/logout") {
      await wa.logout();
      return sendJson(res, 200, { ok: true, status: "DISCONNECTED" });
    }

    if (req.method === "POST" && pathname === "/send") {
      const body = await readJsonBody(req);
      if (!body.to || !body.text) {
        return sendJson(res, 400, {
          error: "`to` and `text` are required",
        });
      }
      const result = await wa.send(body.to, body.text);
      return sendJson(res, result.ok ? 200 : 502, result);
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    console.error(
      "[wa-worker] Request error:",
      err instanceof Error ? err.message : err
    );
    if (err instanceof BadJsonError) {
      return sendJson(res, 400, { error: "invalid_json" });
    }
    return sendJson(res, 500, { error: "worker_request_failed" });
  }
}

export function createWorkerServer({ wa, secret }) {
  return http.createServer((req, res) => {
    void handleWorkerRequest(req, res, { wa, secret });
  });
}

export function startWorkerServer() {
  loadWorkerEnvFiles();

  const secret = process.env.WA_WORKER_SECRET || process.env.WORKER_SECRET || "";
  if (secret.length < 32) {
    console.error(
      "[wa-worker] ERROR: WA_WORKER_SECRET (or WORKER_SECRET) must be set and at least 32 characters."
    );
    process.exit(1);
  }

  const port = Number(process.env.WA_WORKER_PORT || process.env.PORT || 4100);
  const host = process.env.HOST || "127.0.0.1";

  const wa = new WhatsAppLink();
  wa.resume().catch((err) => {
    console.warn("[wa-worker] resume notice:", err instanceof Error ? err.message : err);
  });

  const server = createWorkerServer({ wa, secret });
  server.listen(port, host, () => {
    console.log(`[wa-worker] listening on ${host}:${port}`);
  });
  return { server, wa };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isEntrypoint) {
  startWorkerServer();
}
