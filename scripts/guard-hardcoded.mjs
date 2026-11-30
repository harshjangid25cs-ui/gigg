import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Strict allowlist for the hardcoded values guard.
 * Only breakpoint values inside @media queries or Tailwind breakpoint setup,
 * 1px, 2px, 3px border or outline widths, and 100dvh for viewport sizing are permitted.
 */
export const ALLOWLIST = {
  // Border and outline widths
  borderOutlineWidths: new Set(["1px", "2px", "3px"]),
  // Breakpoint values inside @media queries or breakpoint declarations
  breakpoints: new Set(["320px", "360px", "390px", "640px", "767px", "768px", "1023px", "1024px", "1200px", "1280px", "1440px"]),
  // Dynamic viewport height units (100dvh required per DESIGN.md and frontend rules)
  allowedUnits: new Set(["100dvh"]),
};

/**
 * Regexes matching default Tailwind utilities that bypass DESIGN.md tokens:
 * 1. Numeric spacing (e.g. p-4, py-20, gap-5, m-2, w-64, h-12, size-10) and default container scales (max-w-md, max-w-7xl)
 * 2. Named palette colors (e.g. bg-red-500, text-slate-900, text-white, bg-black)
 * 3. Default radii (e.g. rounded-xl, rounded-2xl, rounded-3xl, bare rounded)
 * 4. Default font sizes (e.g. text-sm, text-xl, text-xs, text-base, text-lg)
 */
export const FORBIDDEN_TAILWIND_PATTERNS = {
  numericSpacing: /\b-?(?:p[xytbrsle]?|m[xytbrsle]?|gap(?:-[xy])?|space-[xy]|size|w|min-w|max-w|h|min-h|max-h|inset(?:-[xy])?|top|bottom|left|right|start|end)-[1-9]\d*(?:\.\d+)?\b/g,
  defaultContainerScales: /\b(?:max-w|min-w)-(?:xs|sm|md|lg|xl|[2-7]?xl|prose)\b/g,
  namedPaletteColors: /\b(?:bg|text|border|outline|ring|divide|fill|stroke|accent|caret)-(?:(?:slate|gray|zinc|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?:-[0-9]+)?|neutral-[0-9]+|white|black)\b/g,
  defaultRadii: /\brounded(?:-[trblse]{1,2})?-(?:xl|[2-4]xl|xs)\b|\brounded\b(?!\s*-\s*[a-zA-Z0-9_\[])/g,
  defaultFontSize: /\btext-(?:xs|sm|base|lg|xl|[2-9]xl)\b/g,
};

/**
 * Validates a single file content string for hardcoded design values and forbidden Tailwind utilities.
 * Returns an array of error messages (empty array if completely clean).
 */
export function checkHardcodedContent(content, fileName = "sample") {
  const errors = [];
  const lines = content.split("\n");

  lines.forEach((line, index) => {
    const lineNum = index + 1;
    const trimmed = line.trim();

    // Skip comments
    if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("{/*")) {
      return;
    }

    // 1. Check for 100vh (must use 100dvh)
    if (/\b100vh\b/.test(line)) {
      errors.push(`[Line ${lineNum}] Forbidden '100vh' detected. Use '100dvh' per DESIGN.md and frontend rules.`);
    }

    // 2. Check for Hex colors (#fff, #0F172A, etc.)
    const hexMatches = line.match(/#([0-9a-fA-F]{3,8})\b/g);
    if (hexMatches) {
      errors.push(`[Line ${lineNum}] Forbidden hex color(s) [${hexMatches.join(", ")}]. Use DESIGN.md color tokens via var(--color-*) instead.`);
    }

    // 3. Check for Tailwind arbitrary values like w-[37px], text-[#fff], p-[16px]
    // Arbitrary values referencing var(--...) are allowed, e.g. bg-[var(--color-primary)]
    const arbitraryMatches = line.match(/[\w-]+-\[([^\]]+)\]/g);
    if (arbitraryMatches) {
      arbitraryMatches.forEach((match) => {
        // If it uses var(--...), it is allowed
        if (/\[var\(--[a-zA-Z0-9_-]+\)\]/.test(match)) {
          return;
        }

        // Check if it's an allowed border or outline width, e.g. border-[1px], outline-[3px], outline-offset-[2px], or 100dvh
        const innerMatch = match.match(/\[([^\]]+)\]/);
        const innerVal = innerMatch ? innerMatch[1].trim() : "";
        if (ALLOWLIST.borderOutlineWidths.has(innerVal) || ALLOWLIST.allowedUnits.has(innerVal)) {
          return;
        }

        errors.push(`[Line ${lineNum}] Forbidden arbitrary Tailwind value '${match}'. Arbitrary values are only allowed if referencing a CSS variable via var(--*), or 1px/2px/3px border/outline, or 100dvh.`);
      });
    }

    // 4. Check for raw px values (e.g. 16px, 24px, 48px)
    const pxMatches = line.match(/(\d+)px/g);
    if (pxMatches) {
      const isMediaQuery = /@media|\(min-width|\(max-width/.test(line);

      pxMatches.forEach((pxVal) => {
        // In media query context, check allowlisted breakpoints
        if (isMediaQuery && ALLOWLIST.breakpoints.has(pxVal)) {
          return;
        }

        // In any context, check allowlisted border / outline widths
        if (ALLOWLIST.borderOutlineWidths.has(pxVal)) {
          return;
        }

        errors.push(`[Line ${lineNum}] Forbidden raw px value '${pxVal}'. Values must use DESIGN.md tokens (spacing, typography, radius) or allowed breakpoints inside @media.`);
      });
    }

    // 5. Check for default Tailwind utilities bypassing DESIGN.md
    // 5a. Numeric spacing
    const numSpacingMatches = line.match(FORBIDDEN_TAILWIND_PATTERNS.numericSpacing);
    if (numSpacingMatches) {
      errors.push(`[Line ${lineNum}] Forbidden default numeric spacing utility [${numSpacingMatches.join(", ")}]. Use DESIGN.md spacing tokens (xs, sm, md, lg, xl, 2xl, tap-min) instead.`);
    }

    // 5b. Default container scales
    const containerMatches = line.match(FORBIDDEN_TAILWIND_PATTERNS.defaultContainerScales);
    if (containerMatches) {
      errors.push(`[Line ${lineNum}] Forbidden default container scale [${containerMatches.join(", ")}]. Use DESIGN.md layout rules or w-full instead.`);
    }

    // 5c. Named palette colors
    const paletteMatches = line.match(FORBIDDEN_TAILWIND_PATTERNS.namedPaletteColors);
    if (paletteMatches) {
      errors.push(`[Line ${lineNum}] Forbidden default palette color [${paletteMatches.join(", ")}]. Use DESIGN.md color tokens (primary, secondary, tertiary, surface, neutral, border, success, warning, danger, disabled) instead.`);
    }

    // 5d. Default radii
    const radiiMatches = line.match(FORBIDDEN_TAILWIND_PATTERNS.defaultRadii);
    if (radiiMatches) {
      errors.push(`[Line ${lineNum}] Forbidden default radius [${radiiMatches.join(", ")}]. Use DESIGN.md radius tokens (rounded-sm, rounded-md, rounded-lg, rounded-full) instead.`);
    }

    // 5e. Default font sizes
    const fontSizeMatches = line.match(FORBIDDEN_TAILWIND_PATTERNS.defaultFontSize);
    if (fontSizeMatches) {
      errors.push(`[Line ${lineNum}] Forbidden default font-size [${fontSizeMatches.join(", ")}]. Use DESIGN.md typography tokens (text-h1, text-h1-lg, text-h2, text-h3, text-body-lg, text-body-md, text-body-sm, text-label-lg, text-label-sm, text-money) instead.`);
    }
  });

  return errors;
}

/**
 * Scans directories (app/ and components/) excluding app/tokens.css
 */
export function checkHardcodedDirectories(rootDir) {
  const targetDirs = [
    path.join(rootDir, "app"),
    path.join(rootDir, "components"),
  ];

  const allErrors = [];

  function scanDir(dir) {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scanDir(fullPath);
      } else if (entry.isFile()) {
        // Skip app/tokens.css
        const relativePath = path.relative(rootDir, fullPath).replace(/\\/g, "/");
        if (relativePath === "app/tokens.css") {
          continue;
        }

        // Only scan code / style files (.ts, .tsx, .js, .jsx, .css)
        if (/\.(tsx?|jsx?|css)$/.test(entry.name)) {
          const content = fs.readFileSync(fullPath, "utf8");
          const fileErrors = checkHardcodedContent(content, relativePath);
          if (fileErrors.length > 0) {
            allErrors.push({ file: relativePath, errors: fileErrors });
          }
        }
      }
    }
  }

  targetDirs.forEach((dir) => scanDir(dir));
  return allErrors;
}

// CLI execution
const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const results = checkHardcodedDirectories(rootDir);

  if (results.length > 0) {
    console.error("❌ Hardcoded values guard failed!");
    results.forEach(({ file, errors }) => {
      console.error(`\nFile: ${file}`);
      errors.forEach((err) => console.error(`  - ${err}`));
    });
    process.exit(1);
  } else {
    console.log("✔ Hardcoded values guard passed: no forbidden hex colors, raw px, 100vh, or default Tailwind utilities found.");
    process.exit(0);
  }
}
