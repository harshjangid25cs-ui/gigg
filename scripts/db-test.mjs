import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { assertLocalDbUrl } from "./assert-local-db.mjs";

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const LOCAL_OWNER_URL =
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_APP_URL =
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";

console.log("[db:test] Running safety guard: asserting local database targets...");
if (process.env.DATABASE_URL) {
  assertLocalDbUrl(process.env.DATABASE_URL);
}
if (process.env.MIGRATION_DATABASE_URL) {
  assertLocalDbUrl(process.env.MIGRATION_DATABASE_URL);
}
assertLocalDbUrl(LOCAL_OWNER_URL);
assertLocalDbUrl(LOCAL_APP_URL);

const testsDir = path.join(rootDir, "db", "tests");
const testFiles = fs
  .readdirSync(testsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();

if (testFiles.length === 0) {
  console.error("[db:test] ERROR: No .sql test files found in db/tests.");
  process.exit(1);
}

const pool = new Pool({ connectionString: LOCAL_OWNER_URL });

try {
  for (const file of testFiles) {
    const filePath = path.join(testsDir, file);
    const sql = fs.readFileSync(filePath, "utf8");
    console.log(`[db:test] Running ${file}...`);
    const client = await pool.connect();
    try {
      await client.query(sql);
      console.log(`✔ [db:test] ${file} passed.`);
    } finally {
      client.release();
    }
  }
  console.log(`\n✔ All ${testFiles.length} SQL test files passed.`);
} catch (err) {
  const details =
    err instanceof Error && err.message
      ? err.message
      : err instanceof AggregateError
        ? err.errors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ")
        : String(err);
  console.error("\n❌ [db:test] SQL test failed:", details);
  process.exitCode = 1;
} finally {
  await pool.end();
}

if (process.exitCode && process.exitCode !== 0) {
  process.exit(process.exitCode);
}

console.log("\n[db:test] Running Vitest DB integration tests (tests/integration)...");
const vitestBin = path.join(rootDir, "node_modules", "vitest", "vitest.mjs");
execFileSync(
  process.execPath,
  [vitestBin, "run", "--config", "vitest.integration.config.ts"],
  {
    stdio: "inherit",
    cwd: rootDir,
    env: {
      ...process.env,
      DATABASE_URL: LOCAL_APP_URL,
      MIGRATION_DATABASE_URL: LOCAL_OWNER_URL,
    },
  }
);
