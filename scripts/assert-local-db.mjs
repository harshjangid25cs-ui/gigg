import { fileURLToPath } from "node:url";

const ALLOWED_LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Validates that a database URL points strictly to a local host.
 * Throws an Error (or exits non-zero if executed directly) if the host is remote.
 * Ensures credentials (passwords) are NEVER printed to stdout/stderr.
 */
export function assertLocalDbUrl(urlString) {
  if (!urlString || typeof urlString !== "string") {
    throw new Error("[assert-local-db] ERROR: No database URL provided.");
  }

  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error("[assert-local-db] ERROR: Invalid URL format.");
  }

  const hostname = parsed.hostname.toLowerCase();

  if (!ALLOWED_LOCAL_HOSTS.has(hostname)) {
    // Redact password from sanitized log output
    const sanitizedUrl = `${parsed.protocol}//${parsed.username ? parsed.username + ":***@" : ""}${parsed.host}${parsed.pathname}`;
    const errMsg = `[assert-local-db] SAFETY GUARD TRIGGERED: Refusing to operate on non-local database host '${hostname}' (${sanitizedUrl}). Allowed hosts: ${Array.from(ALLOWED_LOCAL_HOSTS).join(", ")}`;
    console.error(errMsg);
    throw new Error(errMsg);
  }

  return true;
}

// If executed directly from CLI
const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  const urlToCheck = process.argv[2] || process.env.DATABASE_URL || "postgres://postgres:postgres@localhost:5433/giggs_dev";
  try {
    assertLocalDbUrl(urlToCheck);
    console.log("[assert-local-db] Host is local. Proceeding safely.");
    process.exit(0);
  } catch {
    process.exit(1);
  }
}
