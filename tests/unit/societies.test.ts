import { describe, expect, it } from "vitest";
import { mapApiError } from "@/lib/api/errors";
import { createDriveBodySchema } from "@/lib/api/handlers/drives";
import {
  decideMembershipBodySchema,
  requestMembershipBodySchema,
} from "@/lib/api/handlers/societies";
import { POST as prodCreateDrivePOST } from "@/app/api/drives/route";
import { GET as prodOpenDrivesGET } from "@/app/api/drives/open/route";
import { POST as prodOpenDrivePOST } from "@/app/api/drives/[id]/open/route";
import { POST as prodClaimDrivePOST } from "@/app/api/drives/[id]/claim/route";
import { POST as prodRequestMemPOST } from "@/app/api/societies/[id]/members/route";
import { GET as prodSocietyDrivesGET } from "@/app/api/societies/[id]/drives/route";
import { POST as prodDecideMemPOST } from "@/app/api/members/[id]/decision/route";

const ID_1 = "11111111-1111-4111-8111-111111111111";

describe("T15 Society Membership & Drives Unit Tests", () => {
  it("validates strict Zod 4 schemas and rejects unknown fields", () => {
    expect(requestMembershipBodySchema.parse({ flat_id: ID_1 })).toEqual({
      flat_id: ID_1,
    });
    expect(() =>
      requestMembershipBodySchema.parse({ flat_id: ID_1, status: "approved" })
    ).toThrow();

    expect(decideMembershipBodySchema.parse({ decision: "approve" })).toEqual({
      decision: "approve",
    });
    expect(() =>
      decideMembershipBodySchema.parse({ decision: "removed" })
    ).toThrow();

    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    expect(
      createDriveBodySchema.parse({
        skill_id: ID_1,
        scheduled_date: "2027-01-15",
        expires_at: futureIso,
      })
    ).toEqual({
      skill_id: ID_1,
      scheduled_date: "2027-01-15",
      expires_at: futureIso,
    });
    expect(() =>
      createDriveBodySchema.parse({
        skill_id: ID_1,
        scheduled_date: "01-15-2027",
        expires_at: futureIso,
      })
    ).toThrow();
    expect(() =>
      createDriveBodySchema.parse({
        skill_id: ID_1,
        scheduled_date: "2027-01-15",
        expires_at: futureIso,
        status: "open",
      })
    ).toThrow();
  });

  it("maps society/drive Postgres P0001 errors cleanly onto documented HTTP statuses", () => {
    expect(
      mapApiError({ code: "P0001", message: "already_requested: exists" })
    ).toMatchObject({ status: 409, code: "conflict" });

    expect(
      mapApiError({ code: "P0001", message: "already_decided: already approved" })
    ).toMatchObject({ status: 409, code: "conflict" });

    expect(
      mapApiError({ code: "P0001", message: "already_taken: claimed" })
    ).toMatchObject({ status: 409, code: "already_taken" });

    expect(
      mapApiError({ code: "P0001", message: "drive_empty: needs queued jobs" })
    ).toMatchObject({ status: 422, code: "rule_violation" });

    expect(
      mapApiError({ code: "P0001", message: "invalid_dates: past scheduled_date" })
    ).toMatchObject({ status: 422, code: "rule_violation" });

    expect(
      mapApiError({ code: "P0001", message: `drive not found: ${ID_1}` })
    ).toMatchObject({ status: 404, code: "not_found" });
  });

  it("fails closed with 401 across all unauthenticated T15 route handlers", async () => {
    const ctx = { params: Promise.resolve({ id: ID_1 }) };

    expect(
      (
        await prodRequestMemPOST(
          new Request(`http://localhost/api/societies/${ID_1}/members`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ flat_id: ID_1 }),
          }),
          ctx
        )
      ).status
    ).toBe(401);

    expect(
      (
        await prodDecideMemPOST(
          new Request(`http://localhost/api/members/${ID_1}/decision`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ decision: "approve" }),
          }),
          ctx
        )
      ).status
    ).toBe(401);

    expect(
      (
        await prodCreateDrivePOST(
          new Request("http://localhost/api/drives", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              skill_id: ID_1,
              scheduled_date: "2027-01-15",
              expires_at: "2027-01-16T00:00:00.000Z",
            }),
          })
        )
      ).status
    ).toBe(401);

    expect(
      (
        await prodOpenDrivePOST(
          new Request(`http://localhost/api/drives/${ID_1}/open`, { method: "POST" }),
          ctx
        )
      ).status
    ).toBe(401);

    expect(
      (
        await prodClaimDrivePOST(
          new Request(`http://localhost/api/drives/${ID_1}/claim`, { method: "POST" }),
          ctx
        )
      ).status
    ).toBe(401);

    expect(
      (
        await prodOpenDrivesGET(
          new Request("http://localhost/api/drives/open", { method: "GET" })
        )
      ).status
    ).toBe(401);

    expect(
      (
        await prodSocietyDrivesGET(
          new Request(`http://localhost/api/societies/${ID_1}/drives`, {
            method: "GET",
          }),
          ctx
        )
      ).status
    ).toBe(401);
  });
});
