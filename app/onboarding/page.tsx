import React from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { withActor } from "@/lib/db";
import { getServerComponentActor } from "@/lib/server-auth";
import { OnboardingForm } from "@/components/auth/OnboardingForm";

export const dynamic = "force-dynamic";

export default async function OnboardingPage() {
  const actor = await getServerComponentActor();

  if (!actor) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Sign in required</h1>
        <p className="text-body-md text-secondary">
          Verify your phone number first before completing account onboarding.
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

  const userRow = await withActor(actor, async (trx) => {
    return await trx
      .selectFrom("users")
      .select(["id", "full_name", "role", "onboarded_at"])
      .where("id", "=", actor.userId)
      .executeTakeFirst();
  });

  if (!userRow) {
    redirect("/login");
  }

  if (
    userRow.onboarded_at !== null ||
    (userRow.role !== "customer" && userRow.role !== "worker")
  ) {
    redirect("/profile");
  }

  return <OnboardingForm initialName={userRow.full_name} />;
}
