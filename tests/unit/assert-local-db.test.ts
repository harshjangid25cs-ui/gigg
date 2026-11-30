import { describe, expect, it } from "vitest";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";

describe("assertLocalDbUrl Database Safety Guard", () => {
  it("passes for standard local database URLs (localhost, 127.0.0.1, ::1)", () => {
    expect(() =>
      assertLocalDbUrl("postgres://postgres:postgres@localhost:5433/giggs_dev")
    ).not.toThrow();

    expect(() =>
      assertLocalDbUrl("postgres://giggs_app:password@127.0.0.1:5433/giggs_dev")
    ).not.toThrow();

    expect(() =>
      assertLocalDbUrl("postgres://giggs_owner:password@[::1]:5433/giggs_dev")
    ).not.toThrow();
  });

  it("refuses remote Neon-style database URLs and throws without leaking passwords", () => {
    const fakePassword = "super_secret_neon_password_987";
    const remoteNeonUrl = `postgres://giggs_owner:${fakePassword}@ep-test.example.neon.tech:5432/neondb?sslmode=require`;

    expect(() => assertLocalDbUrl(remoteNeonUrl)).toThrowError(
      /Refusing to operate on non-local database host 'ep-test\.example\.neon\.tech'/
    );

    // Verify the error message does not contain the sensitive password
    try {
      assertLocalDbUrl(remoteNeonUrl);
    } catch (err: any) {
      expect(err.message).not.toContain(fakePassword);
      expect(err.message).toContain("***");
    }
  });

  it("fails when an invalid URL or empty input is provided", () => {
    expect(() => assertLocalDbUrl("")).toThrow("No database URL provided.");
    expect(() => assertLocalDbUrl("invalid-url-format")).toThrow("Invalid URL format.");
  });
});
