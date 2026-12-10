import React from "react";
import Link from "next/link";
import { withActor } from "@/lib/db";
import { maskIndianPhone } from "@/lib/auth/otp";
import { rupeesToPaise } from "@/lib/format";
import { getServerComponentActor } from "@/lib/server-auth";
import { ProfileView, type ProfilePageData } from "@/components/profile/ProfileView";

export const dynamic = "force-dynamic";

function formatMemberSince(raw: Date | string): string {
  const date = raw instanceof Date ? raw : new Date(raw);
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
}

export default async function ProfilePage() {
  const actor = await getServerComponentActor();

  if (!actor) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Sign in required</h1>
        <p className="text-body-md text-secondary">
          Sign in with your verified WhatsApp phone number to view your Giggs profile.
        </p>
        <Link
          href="/login"
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors"
        >
          Sign in with WhatsApp OTP
        </Link>
      </section>
    );
  }

  const profileData = await withActor(actor, async (trx): Promise<ProfilePageData | null> => {
    const userRow = await trx
      .selectFrom("users")
      .select(["id", "full_name", "phone", "role", "onboarded_at", "created_at"])
      .where("id", "=", actor.userId)
      .executeTakeFirst();

    if (!userRow) {
      return null;
    }

    const baseData: ProfilePageData = {
      id: userRow.id,
      fullName: userRow.full_name,
      maskedPhone: maskIndianPhone(userRow.phone),
      role: userRow.role,
      needsOnboarding:
        userRow.onboarded_at === null &&
        (userRow.role === "customer" || userRow.role === "worker"),
      memberSinceLabel: formatMemberSince(userRow.created_at),
    };

    if (
      userRow.role === "worker" ||
      userRow.role === "society_admin"
    ) {
      const accountRows = await trx
        .selectFrom("payout_accounts")
        .select([
          "id",
          "account_type",
          "upi_vpa",
          "account_holder_name",
          "account_last4",
          "is_default",
          "is_verified",
        ])
        .where("user_id", "=", actor.userId)
        .orderBy("is_default", "desc")
        .orderBy("created_at", "desc")
        .execute();

      baseData.payoutAccounts = accountRows.map((acct) => ({
        id: acct.id,
        accountType: acct.account_type,
        upiVpa: acct.upi_vpa ?? null,
        accountHolderName: acct.account_holder_name ?? null,
        accountLast4: acct.account_last4 ?? null,
        maskedDestination: acct.upi_vpa
          ? acct.upi_vpa
          : acct.account_last4
            ? `••••${acct.account_last4}`
            : "Account on file",
        isDefault: Boolean(acct.is_default),
        isVerified: Boolean(acct.is_verified),
      }));
    }

    if (userRow.role === "customer") {
      const [jobsCountRow, membershipRows] = await Promise.all([
        trx
          .selectFrom("jobs")
          .select((eb) => eb.fn.countAll<string>().as("total"))
          .where("customer_id", "=", actor.userId)
          .executeTakeFirst(),
        trx
          .selectFrom("society_members as sm")
          .innerJoin("flats as f", "f.id", "sm.flat_id")
          .innerJoin("societies as s", "s.id", "f.society_id")
          .select([
            "sm.id",
            "s.name as society_name",
            "f.block",
            "f.flat_number",
            "sm.status",
          ])
          .where("sm.user_id", "=", actor.userId)
          .orderBy("sm.created_at", "desc")
          .execute(),
      ]);

      baseData.customerSummary = {
        totalJobs: Number(jobsCountRow?.total ?? 0),
        memberships: membershipRows.map((row) => ({
          id: row.id,
          societyName: row.society_name,
          flatLabel: row.block ? `${row.block}-${row.flat_number}` : row.flat_number,
          status: row.status,
        })),
      };
    } else if (userRow.role === "worker") {
      const [wpRow, paidPayoutRows] = await Promise.all([
        trx
          .selectFrom("worker_profiles")
          .select([
            "kyc_status",
            "aadhaar_last4",
            "avg_rating",
            "rating_count",
            "is_available",
          ])
          .where("user_id", "=", actor.userId)
          .executeTakeFirst(),
        trx
          .selectFrom("payouts")
          .select(["amount"])
          .where("recipient_user_id", "=", actor.userId)
          .where("status", "=", "paid")
          .execute(),
      ]);

      const paidEarningsPaise = paidPayoutRows.reduce(
        (acc, row) => acc + rupeesToPaise(String(row.amount)),
        0
      );

      baseData.workerSummary = {
        kycStatus: wpRow?.kyc_status ?? "pending",
        isAvailable: wpRow?.is_available ?? false,
        aadhaarLast4: wpRow?.aadhaar_last4 ?? null,
        avgRating: Number(wpRow?.avg_rating ?? 0),
        ratingCount: wpRow?.rating_count ?? 0,
        paidEarningsPaise,
        payoutAccounts: (baseData.payoutAccounts ?? []).map((acct) => ({
          id: acct.id,
          accountType: acct.accountType,
          maskedDestination: acct.maskedDestination,
          isDefault: acct.isDefault,
          isVerified: acct.isVerified,
        })),
      };
    } else if (userRow.role === "society_admin") {
      const societyRows = await trx
        .selectFrom("societies")
        .select(["id", "name", "address"])
        .where("admin_user_id", "=", actor.userId)
        .execute();

      baseData.societyAdminSummary = {
        societies: societyRows,
      };
    }

    return baseData;
  });

  if (!profileData) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Account not found</h1>
        <p className="text-body-md text-secondary">
          Please sign in again to refresh your Giggs session.
        </p>
        <Link
          href="/login"
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors"
        >
          Sign in with WhatsApp OTP
        </Link>
      </section>
    );
  }

  return <ProfileView data={profileData} />;
}
