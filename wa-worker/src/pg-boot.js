import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadWorkerEnvFiles, startWorkerServer } from "./server.js";
import { resolveDataDir } from "./whatsapp.js";

const { Pool } = pg;

loadWorkerEnvFiles();

const DATA_DIR = resolveDataDir();
const DB_URL = process.env.WA_SESSION_DATABASE_URL || "";

const pool = DB_URL ? new Pool({ connectionString: DB_URL, max: 2 }) : null;

function isSafeRelativePosixPath(rel) {
  if (typeof rel !== "string" || rel.length === 0) return false;
  if (rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) return false;
  const parts = rel.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function getAllFiles(dirPath, acc = []) {
  if (!fs.existsSync(dirPath)) return acc;
  for (const entry of fs.readdirSync(dirPath)) {
    const full = path.join(dirPath, entry);
    if (fs.statSync(full).isDirectory()) {
      getAllFiles(full, acc);
    } else {
      const rel = path.relative(DATA_DIR, full).split(path.sep).join("/");
      if (isSafeRelativePosixPath(rel)) {
        acc.push(rel);
      }
    }
  }
  return acc;
}

export async function restoreSessionFromPostgres(overridePool = pool) {
  if (!overridePool) {
    console.warn(
      "[wa-worker:boot] WA_SESSION_DATABASE_URL unset; using local disk WA_DATA_DIR only."
    );
    return;
  }

  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    const { rows } = await overridePool.query(
      "SELECT filename, content FROM public.wa_session_files"
    );
    let restored = 0;
    for (const row of rows) {
      if (!isSafeRelativePosixPath(row.filename)) continue;
      const target = path.resolve(DATA_DIR, ...row.filename.split("/"));
      if (!target.startsWith(path.resolve(DATA_DIR))) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(row.content, "base64"));
      restored++;
    }
    console.log(
      restored > 0
        ? `[wa-worker:boot] Restored ${restored} WhatsApp session file(s) from Postgres.`
        : "[wa-worker:boot] No persisted WhatsApp session files in Postgres; waiting for QR or pairing link."
    );
  } catch (err) {
    console.error(
      "[wa-worker:boot] Failed to restore session files from Postgres:",
      err instanceof Error ? err.message : err
    );
  }
}

let isSyncing = false;

export async function syncSessionToPostgres(overridePool = pool) {
  if (!overridePool || isSyncing || !fs.existsSync(DATA_DIR)) return;
  isSyncing = true;

  let client;
  try {
    const relFiles = getAllFiles(DATA_DIR);
    client = await overridePool.connect();
    await client.query("BEGIN");

    if (relFiles.length > 0) {
      for (const rel of relFiles) {
        const localFile = path.resolve(DATA_DIR, ...rel.split("/"));
        const content = fs.readFileSync(localFile).toString("base64");
        await client.query(
          `INSERT INTO public.wa_session_files (filename, content, updated_at)
           VALUES ($1, $2, now())
           ON CONFLICT (filename) DO UPDATE
             SET content = EXCLUDED.content,
                 updated_at = EXCLUDED.updated_at`,
          [rel, content]
        );
      }
    }

    const { rows: existing } = await client.query(
      "SELECT filename FROM public.wa_session_files"
    );
    const activeSet = new Set(relFiles);
    const stale = existing.map((r) => r.filename).filter((f) => !activeSet.has(f));
    if (stale.length > 0) {
      await client.query(
        "DELETE FROM public.wa_session_files WHERE filename = ANY($1::text[])",
        [stale]
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }
    console.error(
      "[wa-worker:boot] Failed syncing WhatsApp session files:",
      err instanceof Error ? err.message : err
    );
  } finally {
    if (client) {
      client.release();
    }
    isSyncing = false;
  }
}

async function boot() {
  await restoreSessionFromPostgres();
  startWorkerServer();

  const syncTimer = setInterval(() => {
    void syncSessionToPostgres();
  }, 20_000);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(syncTimer);
    console.log(`[wa-worker:boot] ${signal} received; flushing session state...`);
    await syncSessionToPostgres();
    if (pool) {
      await pool.end();
    }
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

const isPgBootEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isPgBootEntrypoint) {
  boot().catch((err) => {
    console.error("[wa-worker:boot] Fatal error:", err);
    process.exit(1);
  });
}
