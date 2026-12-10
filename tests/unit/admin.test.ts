import { describe, expect, it, vi } from "vitest";
import type { AuthSessionVerifier } from "@/lib/auth";
import type { DbClient } from "@/lib/db";
import {
  createAdminFlatHandler,
  createAdminOverviewHandler,
  createAdminReviewWorkerKycHandler,
  createAdminServiceHandler,
  createAdminSetUserRoleHandler,
  createAdminSetWorkerSkillHandler,
  createAdminSkillHandler,
  createAdminSocietyHandler,
  createFlatBodySchema,
  createServiceBodySchema,
  createSkillBodySchema,
  createSocietyBodySchema,
  createUpdateAdminServiceHandler,
  createUpdateAdminSocietyHandler,
  createUpdatePlatformSettingsHandler,
  reviewWorkerKycBodySchema,
  setUserRoleBodySchema,
  setWorkerSkillBodySchema,
  updatePlatformSettingsBodySchema,
  updateServiceBodySchema,
  updateSocietyBodySchema,
} from "@/lib/api/handlers/admin";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";

function makeVerifier(session: { userId: string; role: string } | null): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

function makeUnusedDbSpy(): DbClient {
  return {
    db: {
      transaction: () => ({
        execute: vi.fn(async () => {
          throw new Error("DB must not be touched for unauthorized or invalid requests");
        }),
      }),
    },
  } as unknown as DbClient;
}

describe("Company Admin Unit Tests", () => {
  describe("Strict Zod Validation", () => {
    it("validates updatePlatformSettingsBodySchema and rejects unknown keys or empty patches", () => {
      expect(updatePlatformSettingsBodySchema.safeParse({}).success).toBe(false);
      expect(
        updatePlatformSettingsBodySchema.safeParse({
          city_name: "Bengaluru",
          unknown_flag: true,
        }).success
      ).toBe(false);
      expect(
        updatePlatformSettingsBodySchema.safeParse({
          app_name: "Giggs Pro",
          poll_interval_ms: 5000,
          maintenance_mode: true,
          worker_share_bps: 7500,
          warranty_hold_bps: 1000,
          platform_fee_bps: 1500,
        }).success
      ).toBe(true);
    });

    it("validates skill, service, user role, KYC, worker skill, society, and flat schemas", () => {
      expect(createSkillBodySchema.safeParse({ name: "ac_repair" }).success).toBe(true);
      expect(createSkillBodySchema.safeParse({ name: "-bad" }).success).toBe(false);

      expect(
        createServiceBodySchema.safeParse({
          skill_id: VALID_UUID,
          name: "Tap Repair",
          required_level: "standard",
          visit_fee: 99,
          base_rate: 499,
        }).success
      ).toBe(true);
      expect(
        createServiceBodySchema.safeParse({
          skill_id: VALID_UUID,
          name: "Tap Repair",
          required_level: "standard",
          visit_fee: -10,
          base_rate: 499,
        }).success
      ).toBe(false);
      expect(updateServiceBodySchema.safeParse({}).success).toBe(false);

      expect(setUserRoleBodySchema.safeParse({ role: "society_admin" }).success).toBe(true);
      expect(setUserRoleBodySchema.safeParse({ role: "root" }).success).toBe(false);

      expect(
        reviewWorkerKycBodySchema.safeParse({
          kyc_status: "verified",
          aadhaar_last4: "4321",
        }).success
      ).toBe(true);
      expect(
        reviewWorkerKycBodySchema.safeParse({
          kyc_status: "verified",
          aadhaar_last4: "12ab",
        }).success
      ).toBe(false);

      expect(
        setWorkerSkillBodySchema.safeParse({
          skill_id: VALID_UUID,
          skill_level: "heavy",
        }).success
      ).toBe(true);

      expect(
        createSocietyBodySchema.safeParse({
          name: "Emerald RWA",
          address: "Vaishali Nagar, Jaipur",
          location: { lat: 26.91, lng: 75.78 },
          admin_user_id: VALID_UUID,
          commission_bps: 200,
        }).success
      ).toBe(true);
      expect(updateSocietyBodySchema.safeParse({}).success).toBe(false);

      expect(createFlatBodySchema.safeParse({ block: "A", flat_number: "402" }).success).toBe(true);
      expect(createFlatBodySchema.safeParse({ block: "", flat_number: "402" }).success).toBe(false);
    });
  });

  describe("Auth & Role Guards (401 / 403 fail-closed)", () => {
    it("rejects unauthenticated callers with 401 and non-super_admin roles with 403", async () => {
      const dbClient = makeUnusedDbSpy();
      const params = Promise.resolve({ id: VALID_UUID });

      for (const session of [
        null,
        { userId: VALID_UUID, role: "customer" },
        { userId: VALID_UUID, role: "worker" },
        { userId: VALID_UUID, role: "society_admin" },
      ]) {
        const expectedStatus = session === null ? 401 : 403;
        const verifier = makeVerifier(session);

        const resOverview = await createAdminOverviewHandler({ verifier, dbClient })(
          new Request("http://localhost/api/admin/overview")
        );
        expect(resOverview.status).toBe(expectedStatus);

        const resSettings = await createUpdatePlatformSettingsHandler({ verifier, dbClient })(
          new Request("http://localhost/api/admin/settings", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ city_name: "Delhi" }),
          })
        );
        expect(resSettings.status).toBe(expectedStatus);

        const resSkill = await createAdminSkillHandler({ verifier, dbClient })(
          new Request("http://localhost/api/admin/skills", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "plumber" }),
          })
        );
        expect(resSkill.status).toBe(expectedStatus);

        const resSvc = await createAdminServiceHandler({ verifier, dbClient })(
          new Request("http://localhost/api/admin/services", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              skill_id: VALID_UUID,
              name: "Test",
              required_level: "standard",
              visit_fee: 99,
              base_rate: 499,
            }),
          })
        );
        expect(resSvc.status).toBe(expectedStatus);

        const resUpdSvc = await createUpdateAdminServiceHandler({ verifier, dbClient })(
          new Request(`http://localhost/api/admin/services/${VALID_UUID}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ is_active: false }),
          }),
          { params }
        );
        expect(resUpdSvc.status).toBe(expectedStatus);

        const resRole = await createAdminSetUserRoleHandler({ verifier, dbClient })(
          new Request(`http://localhost/api/admin/users/${VALID_UUID}/role`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ role: "society_admin" }),
          }),
          { params }
        );
        expect(resRole.status).toBe(expectedStatus);

        const resKyc = await createAdminReviewWorkerKycHandler({ verifier, dbClient })(
          new Request(`http://localhost/api/admin/workers/${VALID_UUID}/kyc`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ kyc_status: "verified" }),
          }),
          { params }
        );
        expect(resKyc.status).toBe(expectedStatus);

        const resWorkerSkill = await createAdminSetWorkerSkillHandler({ verifier, dbClient })(
          new Request(`http://localhost/api/admin/workers/${VALID_UUID}/skills`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ skill_id: VALID_UUID, skill_level: "heavy" }),
          }),
          { params }
        );
        expect(resWorkerSkill.status).toBe(expectedStatus);

        const resSociety = await createAdminSocietyHandler({ verifier, dbClient })(
          new Request("http://localhost/api/admin/societies", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: "Soc",
              address: "Addr Line 1",
              location: { lat: 26.9, lng: 75.8 },
              admin_user_id: VALID_UUID,
            }),
          })
        );
        expect(resSociety.status).toBe(expectedStatus);

        const resUpdSoc = await createUpdateAdminSocietyHandler({ verifier, dbClient })(
          new Request(`http://localhost/api/admin/societies/${VALID_UUID}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Renamed" }),
          }),
          { params }
        );
        expect(resUpdSoc.status).toBe(expectedStatus);

        const resFlat = await createAdminFlatHandler({ verifier, dbClient })(
          new Request(`http://localhost/api/admin/societies/${VALID_UUID}/flats`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ block: "A", flat_number: "101" }),
          }),
          { params }
        );
        expect(resFlat.status).toBe(expectedStatus);
      }
    });
  });
});
