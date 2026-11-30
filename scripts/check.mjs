import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkHardcodedDirectories } from "./guard-hardcoded.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

console.log("=== Giggs Quality Check (npm run check) ===");

// 1. Design Lint
console.log("\n[1/6] Running design:lint...");
try {
  execSync("npm run design:lint", { stdio: "inherit", cwd: rootDir });
  console.log("✔ design:lint passed (0 errors, 0 warnings).");
} catch (err) {
  console.error("❌ design:lint failed.");
  process.exit(1);
}

// 2. Token Drift Check
console.log("\n[2/6] Checking token drift between DESIGN.md and app/tokens.css...");
import { generateTokensCss } from "./generate-tokens.mjs";
const tokensCssPath = path.join(rootDir, "app", "tokens.css");

if (!fs.existsSync(tokensCssPath)) {
  console.error("❌ Token drift check failed: app/tokens.css does not exist. Run 'npm run design:tokens'.");
  process.exit(1);
}

try {
  const freshTokens = generateTokensCss(rootDir).trim() + "\n";
  const onDiskTokens = fs.readFileSync(tokensCssPath, "utf8");

  // Normalize line endings
  const normalize = (s) => s.replace(/\r\n/g, "\n").trim();

  if (normalize(freshTokens) !== normalize(onDiskTokens)) {
    console.error("❌ Token drift detected!");
    console.error("app/tokens.css does not match the tokens exported from DESIGN.md.");
    console.error("Run 'npm run design:tokens' and commit the changes.");
    process.exit(1);
  }
  console.log("✔ Token drift check passed: app/tokens.css is synchronized with DESIGN.md.");
} catch (err) {
  console.error("❌ Token drift verification failed:", err.message);
  process.exit(1);
}

// 3. Hardcoded Values Guard (Token Enforcement)
console.log("\n[3/6] Running hardcoded values guard across app/ and components/...");
const hardcodedErrors = checkHardcodedDirectories(rootDir);
if (hardcodedErrors.length > 0) {
  console.error("❌ Hardcoded values guard failed! Forbidden hex colors, raw px, 100vh, or arbitrary values found:");
  hardcodedErrors.forEach(({ file, errors }) => {
    console.error(`\nFile: ${file}`);
    errors.forEach((err) => console.error(`  - ${err}`));
  });
  process.exit(1);
}
console.log("✔ Hardcoded values guard passed: strictly using DESIGN.md tokens.");

// 4. TypeScript Typecheck
console.log("\n[4/6] Running TypeScript typecheck (tsc --noEmit)...");
try {
  execSync("npx tsc --noEmit", { stdio: "inherit", cwd: rootDir });
  console.log("✔ TypeScript typecheck passed.");
} catch (err) {
  console.error("❌ TypeScript typecheck failed.");
  process.exit(1);
}

// 5. ESLint
console.log("\n[5/6] Running ESLint...");
try {
  execSync("npx eslint .", { stdio: "inherit", cwd: rootDir });
  console.log("✔ ESLint passed.");
} catch (err) {
  console.error("❌ ESLint failed.");
  process.exit(1);
}

// 6. Vitest
console.log("\n[6/6] Running Vitest unit tests...");
try {
  execSync("npx vitest run", { stdio: "inherit", cwd: rootDir });
  console.log("✔ Vitest unit tests passed.");
} catch (err) {
  console.error("❌ Vitest unit tests failed.");
  process.exit(1);
}

console.log("\n🎉 All quality checks passed successfully!");
