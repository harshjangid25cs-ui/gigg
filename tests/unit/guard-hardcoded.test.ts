import { describe, expect, it } from "vitest";
import { checkHardcodedContent } from "@/scripts/guard-hardcoded.mjs";

describe("Hardcoded Values Guard", () => {
  describe("Forbidden patterns (bad samples)", () => {
    it("fails when a hex color is present", () => {
      const sample = `
        export function BadComponent() {
          return <div style={{ color: "#0F172A" }}>Hello</div>;
        }
      `;
      const errors = checkHardcodedContent(sample, "BadHex.tsx");
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => e.includes("Forbidden hex color"))).toBe(true);
    });

    it("fails when 100vh is used", () => {
      const sample = `
        export function BadHeight() {
          return <main className="min-h-[100vh]">Content</main>;
        }
      `;
      const errors = checkHardcodedContent(sample, "BadHeight.tsx");
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => e.includes("100vh"))).toBe(true);
    });

    it("fails when arbitrary Tailwind values without var(--...) are used", () => {
      const sample = `
        export function BadArbitrary() {
          return <div className="w-[37px] text-[#fff] p-[16px]">Content</div>;
        }
      `;
      const errors = checkHardcodedContent(sample, "BadArbitrary.tsx");
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => e.includes("Forbidden arbitrary Tailwind value"))).toBe(true);
    });

    it("fails on raw px values for spacing, font-size, or dimensions", () => {
      const sample = `
        export function BadPx() {
          return <div style={{ padding: "16px", fontSize: "24px", height: "48px" }}>Content</div>;
        }
      `;
      const errors = checkHardcodedContent(sample, "BadPx.tsx");
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => e.includes("Forbidden raw px value"))).toBe(true);
    });

    it("fails on default Tailwind numeric spacing like py-20 and p-4", () => {
      const sample = `
        export function BadSpacing() {
          return <div className="py-20 p-4 gap-5 m-2 w-64 h-12 size-10">Spacing test</div>;
        }
      `;
      const errors = checkHardcodedContent(sample, "BadSpacing.tsx");
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => e.includes("Forbidden default numeric spacing utility"))).toBe(true);
      expect(errors.some((e) => e.includes("py-20"))).toBe(true);
    });

    it("fails on default Tailwind font sizes like text-sm and text-xl", () => {
      const sample = `
        export function BadFontSize() {
          return <p className="text-sm md:text-xl">Font size test</p>;
        }
      `;
      const errors = checkHardcodedContent(sample, "BadFontSize.tsx");
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => e.includes("Forbidden default font-size"))).toBe(true);
      expect(errors.some((e) => e.includes("text-sm"))).toBe(true);
    });

    it("fails on default Tailwind named palette colors like bg-red-500 and text-slate-900", () => {
      const sample = `
        export function BadPalette() {
          return <button className="bg-red-500 text-slate-900 text-white bg-black">Color test</button>;
        }
      `;
      const errors = checkHardcodedContent(sample, "BadPalette.tsx");
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => e.includes("Forbidden default palette color"))).toBe(true);
      expect(errors.some((e) => e.includes("bg-red-500"))).toBe(true);
    });

    it("fails on default Tailwind radii like rounded-xl and rounded-2xl", () => {
      const sample = `
        export function BadRadius() {
          return <div className="rounded-xl md:rounded-2xl">Radius test</div>;
        }
      `;
      const errors = checkHardcodedContent(sample, "BadRadius.tsx");
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => e.includes("Forbidden default radius"))).toBe(true);
      expect(errors.some((e) => e.includes("rounded-xl"))).toBe(true);
    });
  });

  describe("Permitted patterns (clean samples)", () => {
    it("passes when using CSS variables via var(--...)", () => {
      const sample = `
        export function CleanComponent() {
          return (
            <div className="bg-[var(--color-primary)] text-[var(--color-on-primary)] rounded-[var(--radius-md)] p-[var(--spacing-md)] min-h-[100dvh]">
              <span>Clean Content</span>
            </div>
          );
        }
      `;
      const errors = checkHardcodedContent(sample, "CleanComponent.tsx");
      expect(errors).toEqual([]);
    });

    it("passes for generated token utilities and structural classes", () => {
      const sample = `
        export function CleanTokens() {
          return (
            <div className="flex flex-col gap-md p-md bg-surface text-primary rounded-lg border-[1px] border-border w-full min-h-tap-min">
              <h1 className="text-h1 md:text-h1-lg font-bold text-primary">Heading</h1>
              <p className="text-body-md text-secondary">Body text</p>
              <button className="bg-tertiary text-on-tertiary text-label-lg font-semibold rounded-md min-h-tap-min px-md py-sm hover:bg-tertiary-container">
                Action
              </button>
            </div>
          );
        }
      `;
      const errors = checkHardcodedContent(sample, "CleanTokens.tsx");
      expect(errors).toEqual([]);
    });

    it("passes for allowlisted 1px, 2px, 3px border and outline widths", () => {
      const sample = `
        export function CleanBorders() {
          return (
            <div className="border-b-[1px] border-[var(--color-border)] outline-[3px] outline-offset-[2px]">
              Border Test
            </div>
          );
        }
      `;
      const errors = checkHardcodedContent(sample, "CleanBorders.tsx");
      expect(errors).toEqual([]);
    });

    it("passes for allowlisted breakpoints in @media queries", () => {
      const cleanMediaSample = `
        @media (min-width: 768px) {
          .nav { display: flex; }
        }
        @media (min-width: 1024px) {
          .sidebar { display: block; }
        }
      `;
      expect(checkHardcodedContent(cleanMediaSample, "CleanMedia.css")).toEqual([]);
    });
  });
});
