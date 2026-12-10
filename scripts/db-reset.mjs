import { execFileSync, execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { assertLocalDbUrl } from "./assert-local-db.mjs";

const { Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const LOCAL_MIGRATION_URL =
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

console.log("[db:reset] Running safety guard: asserting target database host is strictly local...");
if (process.env.DATABASE_URL) {
  assertLocalDbUrl(process.env.DATABASE_URL);
}
if (process.env.MIGRATION_DATABASE_URL) {
  assertLocalDbUrl(process.env.MIGRATION_DATABASE_URL);
}
assertLocalDbUrl(LOCAL_MIGRATION_URL);
console.log("[db:reset] Safety guard passed: local environment confirmed.");

console.log("[db:reset] Stopping and removing existing database container and volumes...");
execSync("docker compose down -v", { stdio: "inherit", cwd: rootDir });

console.log("[db:reset] Starting Postgres + PostGIS container (port 5433 -> 5432)...");
execSync("docker compose up -d", { stdio: "inherit", cwd: rootDir });

console.log("[db:reset] Waiting for database healthcheck...");
const maxAttempts = 30;
let attempts = 0;
let healthy = false;

while (attempts < maxAttempts) {
  attempts++;
  try {
    const status = execSync(
      'docker inspect --format="{{.State.Health.Status}}" giggs_postgres',
      { encoding: "utf8" }
    ).trim();

    if (status === "healthy") {
      healthy = true;
      console.log(`[db:reset] Database is healthy and ready on port 5433! (Attempt ${attempts})`);
      break;
    } else {
      console.log(`[db:reset] Status: ${status} (Attempt ${attempts}/${maxAttempts})...`);
    }
  } catch {
    console.log(`[db:reset] Inspect failed, container may still be starting... (Attempt ${attempts}/${maxAttempts})`);
  }

  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
}

if (!healthy) {
  console.error("[db:reset] ERROR: Database failed to reach healthy status within timeout.");
  process.exit(1);
}

console.log("[db:reset] Applying migrations with dbmate...");
const dbmateCli = path.join(rootDir, "node_modules", "dbmate", "dist", "cli.js");
execFileSync(
  process.execPath,
  [
    dbmateCli,
    "--env",
    "MIGRATION_DATABASE_URL",
    "--migrations-dir",
    "./db/migrations",
    "--no-dump-schema",
    "--wait",
    "--wait-timeout",
    "30s",
    "up",
  ],
  {
    stdio: "inherit",
    cwd: rootDir,
    env: {
      ...process.env,
      MIGRATION_DATABASE_URL: LOCAL_MIGRATION_URL,
    },
  }
);

console.log("[db:reset] Provisioning local-only runtime login roles giggs_app_local and giggs_wa_session_local...");
const client = new Client({ connectionString: LOCAL_MIGRATION_URL });
await client.connect();
try {
  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'giggs_app_local') THEN
        CREATE ROLE giggs_app_local
          LOGIN PASSWORD 'giggs_app_local'
          NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT
          IN ROLE giggs_app;
      ELSE
        ALTER ROLE giggs_app_local
          WITH LOGIN PASSWORD 'giggs_app_local'
          NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT;
        GRANT giggs_app TO giggs_app_local;
      END IF;

      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'giggs_wa_session_local') THEN
        CREATE ROLE giggs_wa_session_local
          LOGIN PASSWORD 'giggs_wa_session_local'
          NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT
          IN ROLE giggs_wa_session;
      ELSE
        ALTER ROLE giggs_wa_session_local
          WITH LOGIN PASSWORD 'giggs_wa_session_local'
          NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT;
        GRANT giggs_wa_session TO giggs_wa_session_local;
      END IF;
    END
    $$;
  `);
} finally {
  await client.end();
}

console.log("[db:reset] Clean reset and migrations completed successfully.");
