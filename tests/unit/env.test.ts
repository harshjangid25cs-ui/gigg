import { describe, expect, it, vi } from "vitest";
import { envSchema, getEnv, getRuntimeEnv, runtimeEnvSchema } from "@/lib/env";

describe("Environment Variables Validation (Zod 4)", () => {
  it("passes with valid postgres connection URLs using port 5433", () => {
    const validEnv = {
      DATABASE_URL: "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable",
      MIGRATION_DATABASE_URL: "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable",
    };

    const parsed = envSchema.safeParse(validEnv);
    expect(parsed.success).toBe(true);

    const env = getEnv(validEnv);
    expect(env.DATABASE_URL).toBe(validEnv.DATABASE_URL);
    expect(env.MIGRATION_DATABASE_URL).toBe(validEnv.MIGRATION_DATABASE_URL);
  });

  it("fails when DATABASE_URL is not a valid URL and redacts sensitive passwords from error output", () => {
    const fakeSecretPassword = "secret_db_password_xyz_987";
    const invalidEnvWithPassword = {
      DATABASE_URL: `postgres://user:${fakeSecretPassword}@invalid host/db`,
      MIGRATION_DATABASE_URL: "postgres://postgres:postgres@localhost:5433/giggs_dev",
    };

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      expect(() => getEnv(invalidEnvWithPassword)).toThrow("Invalid environment variables");

      // Verify that console.error output NEVER contains the sensitive password string
      const loggedCalls = consoleErrorSpy.mock.calls.map((c) => c.join(" ")).join(" ");
      expect(loggedCalls).not.toContain(fakeSecretPassword);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("fails when MIGRATION_DATABASE_URL is missing in getEnv()", () => {
    const invalidEnv = {
      DATABASE_URL: "postgres://postgres:postgres@localhost:5433/giggs_dev",
    };

    const parsed = envSchema.safeParse(invalidEnv);
    expect(parsed.success).toBe(false);
  });

  it("passes getRuntimeEnv() with DATABASE_URL alone (MIGRATION_DATABASE_URL absent)", () => {
    const runtimeOnly = {
      DATABASE_URL: "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable",
    };

    expect(runtimeEnvSchema.safeParse(runtimeOnly).success).toBe(true);
    const env = getRuntimeEnv(runtimeOnly);
    expect(env.DATABASE_URL).toBe(runtimeOnly.DATABASE_URL);
  });
});
