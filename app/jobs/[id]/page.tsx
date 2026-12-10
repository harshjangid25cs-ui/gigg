import React from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import * as z from "zod";
import { withActor } from "@/lib/db";
import { getPublicPlatformSettings } from "@/lib/platform-settings";
import { getServerComponentActor } from "@/lib/server-auth";
import { fetchSafeJobForActor } from "@/lib/api/handlers/jobs";
import { JobTracker } from "@/components/jobs/JobTracker";

export const dynamic = "force-dynamic";

const idSchema = z.uuid();

export default async function JobDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  if (!idSchema.safeParse(id).success) {
    notFound();
  }

  const actor = await getServerComponentActor();
  if (!actor) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Sign in required</h1>
        <p className="text-body-md text-secondary">
          Sign in to track this booking.
        </p>
        <div className="flex flex-wrap gap-sm">
          <Link
            href="/login"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors"
          >
            Sign in with WhatsApp OTP
          </Link>
          <Link
            href="/jobs"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors"
          >
            Back to Jobs
          </Link>
        </div>
      </section>
    );
  }

  if (actor.role !== "customer" && actor.role !== "worker") {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Access restricted</h1>
        <p className="text-body-md text-secondary">
          This job tracker is only available to the booking customer and assigned worker.
        </p>
        <Link
          href="/"
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors"
        >
          Return home
        </Link>
      </section>
    );
  }

  const [job, settings] = await Promise.all([
    withActor(actor, async (trx) =>
      fetchSafeJobForActor(trx, actor, id, {
        advanceWaveIfCustomerOpen: false,
      })
    ),
    getPublicPlatformSettings(),
  ]);

  if (!job) {
    notFound();
  }

  return (
    <JobTracker
      initialJob={job}
      pollIntervalMs={settings.poll_interval_ms}
      isCustomer={actor.role === "customer"}
      publicSettings={settings}
    />
  );
}
