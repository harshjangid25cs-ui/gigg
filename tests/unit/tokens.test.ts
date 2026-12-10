import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { generateTokensCss } from "@/scripts/generate-tokens.mjs";

describe("Design Token Generation", () => {
  const rootDir = path.resolve(__dirname, "../../");
  const tokensCssPath = path.join(rootDir, "app", "tokens.css");

  it("app/tokens.css exists on disk", () => {
    expect(fs.existsSync(tokensCssPath)).toBe(true);
  });

  it("app/tokens.css contains key tokens from DESIGN.md", () => {
    const cssContent = fs.readFileSync(tokensCssPath, "utf8");
    expect(cssContent).toContain("@theme");
    expect(cssContent).toContain("--color-primary: #09090b");
    expect(cssContent).toContain("--color-tertiary: #09090b");
    expect(cssContent).toContain("--color-brand: #4f46e5");
    expect(cssContent).toContain("--color-surface: #ffffff");
    expect(cssContent).toContain("--radius-md: 10px");
    expect(cssContent).toContain("--radius-lg: 14px");
    expect(cssContent).toContain("--spacing-tap-min: 48px");
  });

  it("app/tokens.css contains Tailwind v4 line-height mappings", () => {
    const cssContent = fs.readFileSync(tokensCssPath, "utf8");
    expect(cssContent).toContain("--text-h1--line-height: 2.25rem");
    expect(cssContent).toContain("--text-label-lg--line-height: 1.5rem");
    expect(cssContent).toContain("--text-body-md--line-height: 1.5rem");
  });

  it("generateTokensCss produces identical output to app/tokens.css", () => {
    const freshTokens = generateTokensCss(rootDir).trim();
    const onDiskTokens = fs.readFileSync(tokensCssPath, "utf8").trim();
    const normalize = (s: string) => s.replace(/\r\n/g, "\n");
    expect(normalize(freshTokens)).toBe(normalize(onDiskTokens));
  });
});
