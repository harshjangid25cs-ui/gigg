import { execSync } from "node:child_process";
import { assertLocalDbUrl } from "./assert-local-db.mjs";

console.log("[db:reset] Running safety guard: asserting target database host is strictly local...");
if (process.env.DATABASE_URL) {
  assertLocalDbUrl(process.env.DATABASE_URL);
}
if (process.env.MIGRATION_DATABASE_URL) {
  assertLocalDbUrl(process.env.MIGRATION_DATABASE_URL);
}
assertLocalDbUrl("postgres://postgres:postgres@localhost:5433/giggs_dev");
console.log("[db:reset] Safety guard passed: local environment confirmed.");

console.log("[db:reset] Stopping and removing existing database container and volumes...");
execSync("docker compose down -v", { stdio: "inherit" });

console.log("[db:reset] Starting Postgres + PostGIS container (port 5433 -> 5432)...");
execSync("docker compose up -d", { stdio: "inherit" });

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
  } catch (err) {
    console.log(`[db:reset] Inspect failed, container may still be starting... (Attempt ${attempts}/${maxAttempts})`);
  }

  // Sleep 1 second synchronously
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
}

if (!healthy) {
  console.error("[db:reset] ERROR: Database failed to reach healthy status within timeout.");
  process.exit(1);
}
