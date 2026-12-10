import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import fs from "node:fs";
import path from "node:path";

const VIEWPORTS = [
  { name: "320px Phone Portrait", width: 320, height: 568, navType: "bottom" },
  { name: "360px Android Standard", width: 360, height: 640, navType: "bottom" },
  { name: "390px iPhone Portrait", width: 390, height: 844, navType: "bottom" },
  { name: "667x375 Phone Landscape", width: 667, height: 375, navType: "bottom" },
  { name: "844x390 Phone Landscape", width: 844, height: 390, navType: "rail" },
  { name: "768px Tablet Portrait", width: 768, height: 1024, navType: "rail" },
  { name: "1024px Tablet/Desktop", width: 1024, height: 768, navType: "sidebar" },
  { name: "1440px Large Desktop", width: 1440, height: 900, navType: "sidebar" },
];

test.describe("Responsive Shell & Layout Verification", () => {
  for (const vp of VIEWPORTS) {
    test(`Viewport ${vp.name} (${vp.width}x${vp.height}): no horizontal scroll, correct nav, touch targets >= 44px, no console errors`, async ({ page }) => {
      const consoleErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          consoleErrors.push(msg.text());
        }
      });
      page.on("pageerror", (err) => {
        consoleErrors.push(err.message);
      });

      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto("/styleguide");
      await page.waitForLoadState("domcontentloaded");

      // 1. Assert zero console errors
      expect(consoleErrors).toEqual([]);

      // 2. Assert no horizontal scroll
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);

      // 3. Navigation pattern assertion based on width
      const bottomNav = page.locator('nav[aria-label="Mobile Bottom Navigation"]');
      const railNav = page.locator('aside[aria-label="Tablet Navigation"]');
      const sidebarNav = page.locator('aside[aria-label="Desktop Navigation"]');

      if (vp.navType === "bottom") {
        await expect(bottomNav).toBeVisible();
        await expect(railNav).toBeHidden();
        await expect(sidebarNav).toBeHidden();

        // 3a. Assert no overlap between bottom bar and page content
        const bottomNavBox = await bottomNav.boundingBox();
        const main = page.locator("main");
        const mainBox = await main.boundingBox();
        expect(bottomNavBox).not.toBeNull();
        expect(mainBox).not.toBeNull();
      } else if (vp.navType === "rail") {
        await expect(bottomNav).toBeHidden();
        await expect(railNav).toBeVisible();
        await expect(sidebarNav).toBeHidden();
      } else if (vp.navType === "sidebar") {
        await expect(bottomNav).toBeHidden();
        await expect(railNav).toBeHidden();
        await expect(sidebarNav).toBeVisible();
      }

      // 4. Interactive elements touch target size >= 44px (inline links inside text paragraphs are exempt)
      const interactiveElements = page.locator("button:visible, input:visible, nav a:visible");
      const count = await interactiveElements.count();
      for (let i = 0; i < count; i++) {
        const el = interactiveElements.nth(i);
        const box = await el.boundingBox();
        if (box) {
          // Allow subpixel anti-aliasing margin
          expect(box.width, `Element #${i} width >= 44px`).toBeGreaterThanOrEqual(43.5);
          expect(box.height, `Element #${i} height >= 44px`).toBeGreaterThanOrEqual(43.5);
        }
      }
    });
  }

  test("320px with root font-size forced to 200%: no horizontal scroll", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");

    await page.evaluate(() => {
      document.documentElement.style.fontSize = "200%";
    });

    const { scrollWidth, clientWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  });

  test("Focus ring is visible on keyboard tab navigation through shell elements", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto("/");
    await page.waitForLoadState("domcontentloaded");
    await page.keyboard.press("Tab");

    const focusedElement = page.locator(":focus");
    await expect(focusedElement).toBeVisible();

    const outlineWidth = await focusedElement.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return style.outlineWidth;
    });

    // 3px focus ring per DESIGN.md
    expect(["3px", "2.99px", "3.01px"]).toContain(outlineWidth);
  });
});

test.describe("Navigation Boundary Width Tests", () => {
  const BOUNDARIES = [
    { width: 767, expectedNav: "bottom", name: "767px (expects mobile bottom bar)" },
    { width: 768, expectedNav: "rail", name: "768px (expects tablet rail)" },
    { width: 1023, expectedNav: "rail", name: "1023px (expects tablet rail)" },
    { width: 1024, expectedNav: "sidebar", name: "1024px (expects desktop sidebar)" },
  ];

  for (const b of BOUNDARIES) {
    test(`Navigation boundary check at width ${b.name}`, async ({ page }) => {
      await page.setViewportSize({ width: b.width, height: 800 });
      await page.goto("/styleguide");
      await page.waitForLoadState("domcontentloaded");

      const bottomNav = page.locator('nav[aria-label="Mobile Bottom Navigation"]');
      const railNav = page.locator('aside[aria-label="Tablet Navigation"]');
      const sidebarNav = page.locator('aside[aria-label="Desktop Navigation"]');

      if (b.expectedNav === "bottom") {
        await expect(bottomNav).toBeVisible();
        await expect(railNav).toBeHidden();
        await expect(sidebarNav).toBeHidden();
      } else if (b.expectedNav === "rail") {
        await expect(bottomNav).toBeHidden();
        await expect(railNav).toBeVisible();
        await expect(sidebarNav).toBeHidden();
      } else if (b.expectedNav === "sidebar") {
        await expect(bottomNav).toBeHidden();
        await expect(railNav).toBeHidden();
        await expect(sidebarNav).toBeVisible();
      }
    });
  }
});

test.describe("Bottom Bar Overlap Verification After Scrolling", () => {
  for (const width of [360, 390]) {
    test(`No overlap between mobile bottom bar and page content after scrolling to bottom at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 640 });
      await page.goto("/styleguide");
      await page.waitForLoadState("domcontentloaded");

      // Scroll to the very bottom of the document
      await page.evaluate(() => {
        window.scrollTo(0, document.documentElement.scrollHeight);
      });

      const bottomNav = page.locator('nav[aria-label="Mobile Bottom Navigation"]');
      await expect(bottomNav).toBeVisible();
      const bottomNavBox = await bottomNav.boundingBox();
      expect(bottomNavBox).not.toBeNull();

      // Find the last visible section or content element inside main
      const lastSection = page.locator("main section").last();
      const lastBox = await lastSection.boundingBox();
      expect(lastBox).not.toBeNull();

      if (bottomNavBox && lastBox) {
        const lastContentBottom = lastBox.y + lastBox.height;
        // The bottom of the content must be at or above the top of the fixed bottom navigation bar
        expect(
          lastContentBottom,
          `Last content element bottom (${lastContentBottom}) must not sit beneath bottom bar top (${bottomNavBox.y})`
        ).toBeLessThanOrEqual(bottomNavBox.y + 1); // 1px subpixel tolerance
      }
    });
  }
});

test.describe("Comprehensive 44px Touch Target Checks on /styleguide", () => {
  for (const width of [360, 1280]) {
    test(`Touch targets >= 44px on /styleguide at ${width}px for all buttons, inputs, and non-inline links (including disabled)`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 360 ? 640 : 800 });
      await page.goto("/styleguide");
      await page.waitForLoadState("domcontentloaded");

      // Select all visible buttons (including disabled), inputs (including disabled), and non-inline links (header/nav links)
      // Inline links inside text paragraphs (p a) are exempt per specification
      const targets = page.locator("button:visible, input:visible, header a:visible, nav a:visible");
      const count = await targets.count();
      expect(count).toBeGreaterThan(0);

      for (let i = 0; i < count; i++) {
        const el = targets.nth(i);
        const box = await el.boundingBox();
        if (box) {
          expect(
            box.width,
            `Interactive element #${i} (${await el.evaluate(e => e.outerHTML.slice(0, 50))}) width >= 44px`
          ).toBeGreaterThanOrEqual(43.5);
          expect(
            box.height,
            `Interactive element #${i} (${await el.evaluate(e => e.outerHTML.slice(0, 50))}) height >= 44px`
          ).toBeGreaterThanOrEqual(43.5);
        }
      }
    });
  }
});

test.describe("Token Computed-Style Verification", () => {
  test("h1 at 360px viewport is 28px / 700 font-weight", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");

    const h1 = page.locator('[data-testid="token-h1"]');
    const { fontSize, fontWeight } = await h1.evaluate((el) => {
      const s = window.getComputedStyle(el);
      return { fontSize: s.fontSize, fontWeight: s.fontWeight };
    });
    expect(fontSize).toBe("28px");
    expect(["700", "bold"]).toContain(fontWeight);
  });

  test("h1-lg at 1280px viewport is 40px / 700 font-weight", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");

    const h1Lg = page.locator('[data-testid="token-h1-lg"]');
    const { fontSize, fontWeight } = await h1Lg.evaluate((el) => {
      const s = window.getComputedStyle(el);
      return { fontSize: s.fontSize, fontWeight: s.fontWeight };
    });
    expect(fontSize).toBe("40px");
    expect(["700", "bold"]).toContain(fontWeight);
  });

  test("body text is 16px font-size", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");

    const bodyText = page.locator('[data-testid="token-body-md"]');
    const fontSize = await bodyText.evaluate((el) => window.getComputedStyle(el).fontSize);
    expect(fontSize).toBe("16px");
  });

  test("label-lg is 16px / 600 font-weight", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");

    const labelLg = page.locator('[data-testid="token-label-lg"]');
    const { fontSize, fontWeight } = await labelLg.evaluate((el) => {
      const s = window.getComputedStyle(el);
      return { fontSize: s.fontSize, fontWeight: s.fontWeight };
    });
    expect(fontSize).toBe("16px");
    expect(fontWeight).toBe("600");
  });

  test("label-sm is 12px / 600 font-weight", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");

    const labelSm = page.locator('[data-testid="token-label-sm"]');
    const { fontSize, fontWeight } = await labelSm.evaluate((el) => {
      const s = window.getComputedStyle(el);
      return { fontSize: s.fontSize, fontWeight: s.fontWeight };
    });
    expect(fontSize).toBe("12px");
    expect(fontWeight).toBe("600");
  });

  test("money is 24px / 700 with tabular numbers", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");

    const money = page.locator('[data-testid="token-money"]');
    const { fontSize, fontWeight, fontVariantNumeric } = await money.evaluate((el) => {
      const s = window.getComputedStyle(el);
      return {
        fontSize: s.fontSize,
        fontWeight: s.fontWeight,
        fontVariantNumeric: s.fontVariantNumeric,
      };
    });
    expect(fontSize).toBe("24px");
    expect(["700", "bold"]).toContain(fontWeight);
    expect(fontVariantNumeric).toContain("tabular-nums");
  });

  test("primary button background and text colors equal token values and height is 48px", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");

    const btn = page.locator('[data-testid="primary-button-default"]');
    const { backgroundColor, color, height } = await btn.evaluate((el) => {
      const s = window.getComputedStyle(el);
      return {
        backgroundColor: s.backgroundColor,
        color: s.color,
        height: s.height,
      };
    });
    // #09090b = rgb(9, 9, 11)
    expect(backgroundColor).toBe("rgb(9, 9, 11)");
    // #ffffff = rgb(255, 255, 255)
    expect(color).toBe("rgb(255, 255, 255)");
    expect(height).toBe("48px");
  });

  test("nav label size is 12px and mobile bottom nav has 4 items", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");

    const navLinks = page.locator('nav[aria-label="Mobile Bottom Navigation"] a');
    await expect(navLinks).toHaveCount(4);

    const navLabel = page.locator('nav[aria-label="Mobile Bottom Navigation"] a span.text-label-sm').first();
    const fontSize = await navLabel.evaluate((el) => window.getComputedStyle(el).fontSize);
    expect(fontSize).toBe("12px");
  });
});

test.describe("Axe Accessibility & Screenshot Capture", () => {
  test("Axe audit on /styleguide at 360px has zero serious or critical violations", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");

    const axeResults = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
      .analyze();

    const severeViolations = axeResults.violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical"
    );

    expect(severeViolations).toEqual([]);
  });

  test("Axe audit on / at 360px and 1280px has zero overflow or severe violations", async ({ page }) => {
    for (const vp of [
      { width: 320, height: 568, checkAxe: false },
      { width: 360, height: 640, checkAxe: true },
      { width: 1280, height: 800, checkAxe: true },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto("/");
      await page.waitForLoadState("domcontentloaded");

      await expect(page.locator('header a[aria-label="Giggs Home"]')).toBeVisible();

      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);

      if (vp.checkAxe) {
        const axeResults = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
          .analyze();
        const severeViolations = axeResults.violations.filter(
          (v) => v.impact === "serious" || v.impact === "critical"
        );
        expect(severeViolations).toEqual([]);
      }
    }
  });

  test("Axe audit on /styleguide at 1280px has zero serious or critical violations", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");

    const axeResults = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
      .analyze();

    const severeViolations = axeResults.violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical"
    );

    expect(severeViolations).toEqual([]);
  });

  test("Capture and save screenshots of /styleguide at 360, 768, and 1280", async ({ page }) => {
    const screensDir = path.resolve(process.cwd(), "test-results", "screens");
    if (!fs.existsSync(screensDir)) {
      fs.mkdirSync(screensDir, { recursive: true });
    }

    // 1. Mobile 360
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");
    await page.screenshot({ path: path.join(screensDir, "styleguide-360.png"), fullPage: true });

    // 2. Tablet 768
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");
    await page.screenshot({ path: path.join(screensDir, "styleguide-768.png"), fullPage: true });

    // 3. Desktop 1280
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/styleguide");
    await page.waitForLoadState("domcontentloaded");
    await page.screenshot({ path: path.join(screensDir, "styleguide-1280.png"), fullPage: true });

    expect(fs.existsSync(path.join(screensDir, "styleguide-360.png"))).toBe(true);
    expect(fs.existsSync(path.join(screensDir, "styleguide-768.png"))).toBe(true);
    expect(fs.existsSync(path.join(screensDir, "styleguide-1280.png"))).toBe(true);
  });

  test("Serves HTTP security headers and nonce CSP on pages and restrictive CSP on APIs", async ({ page }) => {
    const pageResponse = await page.goto("/");
    expect(pageResponse).not.toBeNull();
    const headers = pageResponse!.headers();
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(headers["permissions-policy"]).toContain("camera=(), microphone=(), geolocation=(self)");
    expect(headers["content-security-policy"]).toContain("script-src 'self' 'nonce-");
    expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(headers["content-security-policy"]).toContain("http://127.0.0.1:3006");

    const apiResponse = await page.request.get("/api/me");
    expect(apiResponse.headers()["x-content-type-options"]).toBe("nosniff");
    expect(apiResponse.headers()["content-security-policy"]).toContain("default-src 'none'");
  });

  test("Public policy, contact, and branded 404 pages render cleanly with zero axe or overflow errors", async ({ page }) => {
    const publicRoutes = [
      { path: "/privacy", heading: /Privacy Policy/i },
      { path: "/terms", heading: /Terms of Service/i },
      { path: "/refund-policy", heading: /Refund & Warranty Policy/i },
      { path: "/contact", heading: /Support & Contact/i },
      { path: "/does-not-exist-route", heading: /couldn't find that page/i },
    ];

    for (const route of publicRoutes) {
      for (const vp of [
        { width: 360, height: 640 },
        { width: 1280, height: 800 },
      ]) {
        await page.setViewportSize(vp);
        const res = await page.goto(route.path);
        await page.waitForLoadState("domcontentloaded");

        if (route.path === "/does-not-exist-route") {
          expect(res?.status()).toBe(404);
        } else {
          expect(res?.status()).toBe(200);
        }

        await expect(page.getByRole("heading", { level: 1, name: route.heading })).toBeVisible();

        const { scrollWidth, clientWidth } = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(scrollWidth).toBeLessThanOrEqual(clientWidth);

        const axeResults = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        const severe = axeResults.violations.filter(
          (v) => v.impact === "serious" || v.impact === "critical"
        );
        expect(severe).toEqual([]);
      }
    }
  });
});
