import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import type { AuthSessionVerifier } from "@/lib/auth";
import { closePool, createDbClient, withActor } from "@/lib/db";
import { OfflineTestOtpProvider, type SendOtpInput } from "@/lib/auth/otp-provider";
import { createSendOtpHandler } from "@/lib/api/handlers/auth";
import { createPostJobHandler } from "@/lib/api/handlers/jobs";
import {
  createAdminFlatHandler,
  createAdminOverviewHandler,
  createAdminReviewWorkerKycHandler,
  createAdminServiceHandler,
  createAdminSetUserRoleHandler,
  createAdminSetWorkerSkillHandler,
  createAdminSkillHandler,
  createAdminSocietyHandler,
  createUpdateAdminServiceHandler,
  createUpdateAdminSocietyHandler,
  createUpdatePlatformSettingsHandler,
  fetchAdminOverviewData,
  type AdminOverviewDto,
} from "@/lib/api/handlers/admin";

const { Pool } = pg;

const LOCAL_APP_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_APP_URL);
assertLocalDbUrl(LOCAL_OWNER_URL);

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 4 });
const appClient = createDbClient(LOCAL_APP_URL, { max: 4 });

const ADM = {
  cust: "a9900000-0000-4000-8000-000000000001",
  worker: "b9900000-0000-4000-8000-000000000001",
  socAdmin: "c9900000-0000-4000-8000-000000000001",
  superAdmin: "d9900000-0000-4000-8000-000000000001",
} as const;

function makeVerifier(session: { userId: string; role: string }): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

async function resetDefaultPlatformSettings() {
  const client = await ownerPool.connect();
  try {
    await client.query(`
      INSERT INTO public.platform_settings (
        id, app_name, tagline, city_name, hero_badge_text, hero_title, hero_subtitle,
        announcement_banner, maintenance_mode, bookings_enabled, drives_enabled,
        poll_interval_ms, worker_share_bps, warranty_hold_bps, platform_fee_bps,
        default_society_commission_bps, warranty_hours, updated_by
      ) VALUES (
        1, 'Giggs', 'Trusted Home Services', 'Jaipur', 'On-Demand & Society Drives',
        'Trusted home repairs, verified at your door',
        'Book background-checked plumbers, electricians, and carpenters across Jaipur with live arrival OTP verification and a 48-hour warranty reserve.',
        NULL, false, true, true, 3000, 8000, 800, 1200, 200, 48, NULL
      )
      ON CONFLICT (id) DO UPDATE
         SET app_name = EXCLUDED.app_name,
             tagline = EXCLUDED.tagline,
             city_name = EXCLUDED.city_name,
             hero_badge_text = EXCLUDED.hero_badge_text,
             hero_title = EXCLUDED.hero_title,
             hero_subtitle = EXCLUDED.hero_subtitle,
             announcement_banner = EXCLUDED.announcement_banner,
             maintenance_mode = EXCLUDED.maintenance_mode,
             bookings_enabled = EXCLUDED.bookings_enabled,
             drives_enabled = EXCLUDED.drives_enabled,
             poll_interval_ms = EXCLUDED.poll_interval_ms,
             worker_share_bps = EXCLUDED.worker_share_bps,
             warranty_hold_bps = EXCLUDED.warranty_hold_bps,
             platform_fee_bps = EXCLUDED.platform_fee_bps,
             default_society_commission_bps = EXCLUDED.default_society_commission_bps,
             warranty_hours = EXCLUDED.warranty_hours,
             wa_otp_template = NULL,
             updated_by = NULL
    `);
  } finally {
    client.release();
  }
}

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await resetDefaultPlatformSettings();
    await client.query(`DELETE FROM public.flats WHERE society_id IN (SELECT id FROM public.societies WHERE admin_user_id = ANY($1::uuid[]))`, [
      [ADM.cust, ADM.worker, ADM.socAdmin, ADM.superAdmin],
    ]);
    await client.query(`DELETE FROM public.societies WHERE admin_user_id = ANY($1::uuid[])`, [
      [ADM.cust, ADM.worker, ADM.socAdmin, ADM.superAdmin],
    ]);
    await client.query(`DELETE FROM public.worker_skills WHERE worker_id = $1`, [ADM.worker]);
    await client.query(`DELETE FROM public.services WHERE name LIKE 'IntAdmin%'`, []);
    await client.query(`DELETE FROM public.skills WHERE name = 'int_admin_skill'`, []);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id = ANY($1::uuid[])`, [
      [ADM.cust, ADM.worker, ADM.socAdmin, ADM.superAdmin],
    ]);
    await client.query(`DELETE FROM public.otp_challenges WHERE phone = '+919877000099'`, []);
    await client.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [
      [ADM.cust, ADM.worker, ADM.socAdmin, ADM.superAdmin],
    ]);
  } finally {
    client.release();
  }
}

describe("Company Admin API Integration Tests", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    const client = await ownerPool.connect();
    try {
      await client.query(
        `INSERT INTO public.users (id, full_name, phone, role) VALUES
           ($1, 'Int Admin Cust', '+919877000001', 'customer'),
           ($2, 'Int Admin Worker', '+919877000002', 'worker'),
           ($3, 'Int Admin Soc', '+919877000003', 'society_admin'),
           ($4, 'Int Admin Super', '+919877000004', 'super_admin')`,
        [ADM.cust, ADM.worker, ADM.socAdmin, ADM.superAdmin]
      );
      await client.query(
        `INSERT INTO public.worker_profiles (user_id, kyc_status) VALUES ($1, 'pending')`,
        [ADM.worker]
      );
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await cleanupFixtures();
    await ownerPool.end();
    await appClient.destroy();
    await closePool();
  });

  it("manages live platform_settings, catalog, worker KYC/skills, user roles, societies/flats, and booking gates", async () => {
    const adminVerifier = makeVerifier({ userId: ADM.superAdmin, role: "super_admin" });
    const custVerifier = makeVerifier({ userId: ADM.cust, role: "customer" });

    // 1. Overview returns settings & seeded records with masked phones
    const directOv = await withActor(
      { userId: ADM.superAdmin, role: "super_admin" },
      (trx) => fetchAdminOverviewData(trx),
      appClient
    );
    expect(directOv.settings.app_name).toBe("Giggs");

    const ovRes = await createAdminOverviewHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(new Request("http://localhost/api/admin/overview"));
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as AdminOverviewDto;
    expect(ov.settings.app_name).toBe("Giggs");
    expect(ov.users.some((u) => u.id === ADM.cust && u.masked_phone.includes("••"))).toBe(true);

    // 2. Reject invalid BPS sum with 422
    const badBpsRes = await createUpdatePlatformSettingsHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request("http://localhost/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ worker_share_bps: 9000 }),
      })
    );
    expect(badBpsRes.status).toBe(422);

    // 3. Update live settings (including disabling bookings) and verify POST /api/jobs respects it
    const patchSettingsRes = await createUpdatePlatformSettingsHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request("http://localhost/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          app_name: "Giggs Admin Test",
          city_name: "Pune",
          bookings_enabled: false,
          announcement_banner: "Scheduled update",
        }),
      })
    );
    expect(patchSettingsRes.status).toBe(200);

    // 4. Create skill & service & update service
    const skillRes = await createAdminSkillHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request("http://localhost/api/admin/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "int_admin_skill" }),
      })
    );
    expect(skillRes.status).toBe(201);
    const skill = (await skillRes.json()) as { id: string; name: string };

    const svcRes = await createAdminServiceHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request("http://localhost/api/admin/services", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          skill_id: skill.id,
          name: "IntAdmin Service",
          required_level: "standard",
          visit_fee: 149,
          base_rate: 699,
        }),
      })
    );
    expect(svcRes.status).toBe(201);
    const svc = (await svcRes.json()) as { id: string; base_rate: number };
    expect(svc.base_rate).toBe(699);

    // Booking blocked while bookings_enabled = false
    const blockedJobRes = await createPostJobHandler({
      verifier: custVerifier,
      dbClient: appClient,
    })(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service_id: svc.id,
          location: { lat: 26.9124, lng: 75.7873 },
          service_address: "Flat 101, Jaipur",
        }),
      })
    );
    expect(blockedJobRes.status).toBe(422);

    // Re-enable bookings
    const reenableRes = await createUpdatePlatformSettingsHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request("http://localhost/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bookings_enabled: true }),
      })
    );
    expect(reenableRes.status).toBe(200);

    const updSvcRes = await createUpdateAdminServiceHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request(`http://localhost/api/admin/services/${svc.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ base_rate: 799, is_active: false }),
      }),
      { params: Promise.resolve({ id: svc.id }) }
    );
    expect(updSvcRes.status).toBe(200);
    const updSvc = (await updSvcRes.json()) as { base_rate: number; is_active: boolean };
    expect(updSvc.base_rate).toBe(799);
    expect(updSvc.is_active).toBe(false);

    // 5. Worker KYC + skill assignment + removal
    const kycRes = await createAdminReviewWorkerKycHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request(`http://localhost/api/admin/workers/${ADM.worker}/kyc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kyc_status: "verified", aadhaar_last4: "8765" }),
      }),
      { params: Promise.resolve({ id: ADM.worker }) }
    );
    expect(kycRes.status).toBe(200);
    const kycBody = (await kycRes.json()) as { kyc_status: string; aadhaar_last4: string };
    expect(kycBody.kyc_status).toBe("verified");
    expect(kycBody.aadhaar_last4).toBe("8765");

    const setSkillRes = await createAdminSetWorkerSkillHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request(`http://localhost/api/admin/workers/${ADM.worker}/skills`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skill_id: skill.id, skill_level: "heavy" }),
      }),
      { params: Promise.resolve({ id: ADM.worker }) }
    );
    expect(setSkillRes.status).toBe(200);

    const rmSkillRes = await createAdminSetWorkerSkillHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request(`http://localhost/api/admin/workers/${ADM.worker}/skills`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skill_id: skill.id, remove: true }),
      }),
      { params: Promise.resolve({ id: ADM.worker }) }
    );
    expect(rmSkillRes.status).toBe(200);

    // 6. User role promotion & self-demotion conflict
    const selfDemoteRes = await createAdminSetUserRoleHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request(`http://localhost/api/admin/users/${ADM.superAdmin}/role`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "customer" }),
      }),
      { params: Promise.resolve({ id: ADM.superAdmin }) }
    );
    expect(selfDemoteRes.status).toBe(409);

    const promoteRes = await createAdminSetUserRoleHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request(`http://localhost/api/admin/users/${ADM.cust}/role`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "society_admin" }),
      }),
      { params: Promise.resolve({ id: ADM.cust }) }
    );
    expect(promoteRes.status).toBe(200);
    expect(((await promoteRes.json()) as { role: string }).role).toBe("society_admin");

    // 7. Create society, update commission, add flat
    const socRes = await createAdminSocietyHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request("http://localhost/api/admin/societies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "IntAdmin Society",
          address: "Malviya Nagar, Jaipur",
          location: { lat: 26.85, lng: 75.81 },
          admin_user_id: ADM.socAdmin,
          commission_bps: 250,
        }),
      })
    );
    expect(socRes.status).toBe(201);
    const soc = (await socRes.json()) as { id: string; commission_bps: number };
    expect(soc.commission_bps).toBe(250);

    const updSocRes = await createUpdateAdminSocietyHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request(`http://localhost/api/admin/societies/${soc.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commission_bps: 350 }),
      }),
      { params: Promise.resolve({ id: soc.id }) }
    );
    expect(updSocRes.status).toBe(200);

    const flatRes = await createAdminFlatHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request(`http://localhost/api/admin/societies/${soc.id}/flats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ block: "B", flat_number: "304" }),
      }),
      { params: Promise.resolve({ id: soc.id }) }
    );
    expect(flatRes.status).toBe(201);

    // 8. Admin sets custom WhatsApp OTP template -> send-otp uses live app_name + template
    const tplRes = await createUpdatePlatformSettingsHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    })(
      new Request("http://localhost/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          app_name: "Giggs OTP Live",
          wa_otp_template: "{{app_name}} login code is {{code}} ({{ttl_minutes}} min)",
        }),
      })
    );
    expect(tplRes.status).toBe(200);

    const capturedOtps: SendOtpInput[] = [];
    const otpRes = await createSendOtpHandler({
      dbClient: appClient,
      otpProvider: new OfflineTestOtpProvider((input) => {
        capturedOtps.push(input);
      }),
      envSource: {
        OTP_HMAC_SECRET: "integration-test-otp-hmac-secret-32chars!",
      },
    })(
      new Request("http://localhost/api/auth/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "9877000099" }),
      })
    );
    expect(otpRes.status).toBe(200);
    expect(capturedOtps).toHaveLength(1);
    expect(capturedOtps[0]?.appName).toBe("Giggs OTP Live");
    expect(capturedOtps[0]?.template).toBe(
      "{{app_name}} login code is {{code}} ({{ttl_minutes}} min)"
    );

    // 9. giggs_app_local cannot access wa_session_files directly
    await expect(
      withActor(
        { userId: ADM.superAdmin, role: "super_admin" },
        (trx) => trx.selectFrom("wa_session_files").selectAll().execute(),
        appClient
      )
    ).rejects.toThrow(/permission denied/i);
  });
});
