import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

export function generateTokensCss(baseDir = rootDir) {
  const designMdBinary = path.join(baseDir, "node_modules", "@google", "design.md", "dist", "index.js");
  const designMdPath = path.join(baseDir, "DESIGN.md");

  if (!fs.existsSync(designMdBinary)) {
    throw new Error(`design.md binary not found at ${designMdBinary}`);
  }
  if (!fs.existsSync(designMdPath)) {
    throw new Error(`DESIGN.md not found at ${designMdPath}`);
  }

  const raw = execSync(`node "${designMdBinary}" export "${designMdPath}" --format css-tailwind`, {
    encoding: "utf8",
  });

  // Extract leading values to generate Tailwind v4 compound --text-<name>--line-height
  const leadingMap = new Map();
  const leadingRegex = /--leading-([a-z0-9-]+):\s*([^;]+);/g;
  let match;
  while ((match = leadingRegex.exec(raw)) !== null) {
    leadingMap.set(match[1], match[2].trim());
  }

  let lineHeights = "\n  /* Tailwind v4 text namespace line-height mappings */\n";
  for (const [name, val] of leadingMap.entries()) {
    lineHeights += `  --text-${name}--line-height: ${val};\n`;
  }

  const idx = raw.lastIndexOf("}");
  if (idx !== -1) {
    return (raw.slice(0, idx) + lineHeights + raw.slice(idx)).trim() + "\n";
  }
  return raw.trim() + "\n";
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  const appDir = path.join(rootDir, "app");
  const tokensCssPath = path.join(appDir, "tokens.css");

  try {
    const css = generateTokensCss(rootDir);
    if (!fs.existsSync(appDir)) {
      fs.mkdirSync(appDir, { recursive: true });
    }
    fs.writeFileSync(tokensCssPath, css, "utf8");
    console.log(`[design:tokens] Successfully generated ${tokensCssPath}`);
  } catch (err) {
    console.error("[design:tokens] ERROR generating tokens:", err.message);
    process.exit(1);
  }
}
