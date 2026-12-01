import { describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { ForbiddenRoleError, UnauthenticatedError } from "@/lib/auth";
import { getCronEnv, getRuntimeEnv } from "@/lib/env";
import { verifyCronBearerToken, assertCronAuthorized } from "@/lib/api/cron-auth";
import { apiErrorResponse, HttpApiError, mapApiError } from "@/lib/api/errors";
import {
  jobIdParamSchema,
  parseParams,
  parseStrictJsonBody,
} from "@/lib/api/validation";

describe("T06 API Unit Helpers", () => {
  describe("mapApiError & apiErrorResponse", () => {
    it("maps auth and HttpApiError instances accurately", () => {
      expect(mapApiError(new UnauthenticatedError())).toEqual({
        status: 401,
        code: "unauthenticated",
        message: "Authentication required",
      });
      expect(mapApiError(new ForbiddenRoleError())).toEqual({
        status: 403,
        code: "forbidden",
        message: "Invalid or unauthorized actor session",
      });
      expect(
        mapApiError(new HttpApiError(404, "not_found", "Job not found"))
      ).toEqual({
        status: 404,
        code: "not_found",
        message: "Job not found",
      });
    });

    it("maps Postgres 42501, 22P02, and P0001 errors per API contract", () => {
      expect(
        mapApiError({ code: "42501", message: "forbidden: worker required" })
      ).toMatchObject({ status: 403, code: "forbidden" });

      expect(
        mapApiError({ code: "22P02", message: "invalid input syntax for uuid" })
      ).toMatchObject({ status: 400, code: "validation_failed" });

      expect(
        mapApiError({ code: "P0001", message: "job not found: 123" })
      ).toMatchObject({ status: 404, code: "not_found" });

      expect(
        mapApiError({ code: "P0001", message: "already_taken: job claimed" })
      ).toMatchObject({ status: 409, code: "already_taken" });

      expect(
        mapApiError({
          code: "P0001",
          message: "invalid_job_transition: open -> closed",
        })
      ).toMatchObject({ status: 409, code: "conflict" });

      expect(
        mapApiError({
          code: "P0001",
          message: "offer_expired: offer is no longer active",
        })
      ).toMatchObject({ status: 409, code: "conflict" });

      expect(
        mapApiError({
          code: "P0001",
          message: "job_expired: job has expired",
        })
      ).toMatchObject({ status: 409, code: "conflict" });

      expect(
        mapApiError({
          code: "P0001",
          message: "after_photo_path is required to complete the job",
        })
      ).toMatchObject({ status: 422, code: "rule_violation" });
    });

    it("unwraps nested cause Postgres errors and sanitizes unknown errors", async () => {
      const wrapped = new Error("query failed", {
        cause: { code: "P0001", message: "already_taken: lost race" },
      });
      expect(mapApiError(wrapped)).toMatchObject({
        status: 409,
        code: "already_taken",
      });

      const resp = apiErrorResponse(
        new Error("postgres://secret:password@host/db")
      );
      expect(resp.status).toBe(500);
      const json = (await resp.json()) as {
        error: { code: string; message: string };
      };
      expect(json.error.code).toBe("internal_error");
      expect(json.error.message).toBe("Internal server error");
      expect(json.error.message).not.toContain("password");
    });

    it("maps Zod errors to 400 validation_failed", () => {
      const schema = z.strictObject({ id: z.uuid() });
      const res = schema.safeParse({ id: "not-a-uuid", extra: true });
      expect(res.success).toBe(false);
      if (!res.success) {
        const mapped = mapApiError(res.error);
        expect(mapped.status).toBe(400);
        expect(mapped.code).toBe("validation_failed");
      }
    });
  });

  describe("parseParams & parseStrictJsonBody", () => {
    it("awaits async params and validates strict UUID", async () => {
      const validId = "11111111-1111-4111-8111-111111111111";
      const parsed = await parseParams(
        jobIdParamSchema,
        Promise.resolve({ id: validId })
      );
      expect(parsed.id).toBe(validId);

      await expect(
        parseParams(jobIdParamSchema, Promise.resolve({ id: "bad-id" }))
      ).rejects.toThrow();
    });

    it("rejects unknown fields and malformed JSON in parseStrictJsonBody", async () => {
      const schema = z.strictObject({ reason: z.string().min(1) });
      const badUnknown = new Request("http://localhost/test", {
        method: "POST",
        body: JSON.stringify({ reason: "ok", userId: "spoof" }),
      });
      await expect(parseStrictJsonBody(schema, badUnknown)).rejects.toThrow();

      const badJson = new Request("http://localhost/test", {
        method: "POST",
        body: "{bad json",
      });
      await expect(parseStrictJsonBody(schema, badJson)).rejects.toMatchObject({
        status: 400,
        code: "validation_failed",
      });
    });
  });

  describe("verifyCronBearerToken, assertCronAuthorized & getCronEnv", () => {
    const validSecret = "test-cron-secret-value-at-least-16-chars";

    it("validates exact bearer token using constant-time SHA-256 timingSafeEqual", () => {
      const req = new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: { authorization: `Bearer ${validSecret}` },
      });
      expect(verifyCronBearerToken(req, validSecret)).toBe(true);
      expect(() =>
        assertCronAuthorized(req, { CRON_SECRET: validSecret })
      ).not.toThrow();
    });

    it("rejects missing header, wrong scheme, wrong length token, and wrong same-length token without throwing RangeError", () => {
      const missing = new Request("http://localhost/api/internal/tick", {
        method: "POST",
      });
      expect(verifyCronBearerToken(missing, validSecret)).toBe(false);
      expect(() =>
        assertCronAuthorized(missing, { CRON_SECRET: validSecret })
      ).toThrow(UnauthenticatedError);

      const wrongScheme = new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: { authorization: `Basic ${validSecret}` },
      });
      expect(verifyCronBearerToken(wrongScheme, validSecret)).toBe(false);

      const wrongShort = new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: { authorization: "Bearer short" },
      });
      expect(verifyCronBearerToken(wrongShort, validSecret)).toBe(false);

      const wrongLong = new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: { authorization: `Bearer ${validSecret}-extra-chars` },
      });
      expect(verifyCronBearerToken(wrongLong, validSecret)).toBe(false);

      const wrongSameLength =
        "X" + validSecret.slice(1);
      expect(wrongSameLength.length).toBe(validSecret.length);
      const sameLenReq = new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: { authorization: `Bearer ${wrongSameLength}` },
      });
      expect(verifyCronBearerToken(sameLenReq, validSecret)).toBe(false);
    });

    it("keeps getRuntimeEnv working without CRON_SECRET and redacts CRON_SECRET in getCronEnv errors", () => {
      const runtime = getRuntimeEnv({
        DATABASE_URL: "postgres://giggs_app_local:pw@localhost:5433/giggs_dev",
      });
      expect(runtime.DATABASE_URL).toContain("localhost:5433");

      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(() =>
          getCronEnv({ CRON_SECRET: "tinysecret" })
        ).toThrow("Invalid environment variables");
        const logged = spy.mock.calls.map((c) => c.join(" ")).join(" ");
        expect(logged).not.toContain("tinysecret");
      } finally {
        spy.mockRestore();
      }
    });
  });
});
