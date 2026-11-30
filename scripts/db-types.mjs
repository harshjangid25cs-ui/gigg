import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertLocalDbUrl } from "./assert-local-db.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const LOCAL_DB_URL =
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

console.log("[db:types] Running safety guard: asserting local database target...");
if (process.env.DATABASE_URL) {
  assertLocalDbUrl(process.env.DATABASE_URL);
}
if (process.env.MIGRATION_DATABASE_URL) {
  assertLocalDbUrl(process.env.MIGRATION_DATABASE_URL);
}
assertLocalDbUrl(LOCAL_DB_URL);

const typesDir = path.join(rootDir, "types");
const outFile = path.join(typesDir, "database.ts");
if (!fs.existsSync(typesDir)) {
  fs.mkdirSync(typesDir, { recursive: true });
}

const codegenBin = path.join(rootDir, "node_modules", "kysely-codegen", "dist", "cli", "bin.js");
if (!fs.existsSync(codegenBin)) {
  console.error(`[db:types] ERROR: kysely-codegen not found at ${codegenBin}`);
  process.exit(1);
}

console.log("[db:types] Generating types/database.ts via kysely-codegen...");
execFileSync(
  process.execPath,
  [
    codegenBin,
    "--dialect",
    "postgres",
    "--url",
    LOCAL_DB_URL,
    "--out-file",
    outFile,
    "--include-pattern",
    "public.!(spatial_ref_sys|geography_columns|geometry_columns|schema_migrations)",
    "--custom-imports",
    JSON.stringify({ GeographyPoint: "../lib/db-types#GeographyPoint" }),
    "--overrides",
    JSON.stringify({
      columns: {
        "worker_profiles.location": "GeographyPoint | null",
        "societies.location": "GeographyPoint",
        "jobs.location": "GeographyPoint",
        "incidents.location": "GeographyPoint | null",
      },
    }),
  ],
  {
    stdio: "inherit",
    cwd: rootDir,
  }
);

const generated = fs.readFileSync(outFile, "utf8");
if (/(?::\s*any\b|\bany\[\]|<any>|\bas\s+any\b|\bRecord<[^,]+,\s*any>)/.test(generated)) {
  console.error("[db:types] ERROR: Generated types/database.ts contains forbidden `any` type.");
  process.exit(1);
}
if (!generated.includes("GeographyPoint")) {
  console.error("[db:types] ERROR: Generated types/database.ts does not reference GeographyPoint.");
  process.exit(1);
}

console.log("[db:types] Successfully generated types/database.ts with typed PostGIS GeographyPoint and zero `any`.");
