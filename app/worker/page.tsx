import React from "react";
import Link from "next/link";
import { POLL_INTERVAL_MS } from "@/lib/config";
import { withActor } from "@/lib/db";
import { getServerComponentActor } from "@/lib/server-auth";
import { fetchJobsListForActor } from "@/lib/api/handlers/jobs";
import type { RedactedOfferDto } from "@/lib/api/handlers/offers";
import { fetchWorkerProfileForActor } from "@/lib/api/handlers/workers";
import { WorkerDashboard } from "@/components/worker/WorkerDashboard";

export const dynamic = "force-dynamic";

export default async function WorkerPage() {
  const actor = await getServerComponentActor();

  if (!actor) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Sign in required</h1>
        <p className="text-body-md text-secondary">
          Please sign in with an active worker session to manage availability and claim offers.
        </p>
        <Link
          href="/"
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold"
        >
          Return home
        </Link>
      </section>
    );
  }

  if (actor.role !== "worker") {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Worker access required</h1>
        <p className="text-body-md text-secondary">
          The worker dashboard is restricted to worker accounts.
        </p>
        <Link
          href="/jobs"
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold"
        >
          Go to Jobs
        </Link>
      </section>
    );
  }

  const data = await withActor(actor, async (trx) => {
    const profile = await fetchWorkerProfileForActor(trx, actor);
    const offerRows = await trx
      .selectFrom("worker_open_offers")
      .select([
        "offer_id",
        "job_id",
        "service",
        "approx_distance_km",
        "offered_price",
        "expires_at",
      ])
      .orderBy("offered_at", "desc")
      .execute();

    const offers: RedactedOfferDto[] = offerRows
      .filter(
        (
          row
        ): row is {
          offer_id: string;
          job_id: string;
          service: string;
          approx_distance_km: string;
          offered_price: string;
          expires_at: Date;
        } =>
          row.offer_id !== null &&
          row.job_id !== null &&
          row.service !== null &&
          row.approx_distance_km !== null &&
          row.offered_price !== null &&
          row.expires_at !== null
      )
      .map((row) => ({
        offer_id: row.offer_id,
        job_id: row.job_id,
        service: row.service,
        approx_distance_km: Number(row.approx_distance_km),
        offered_price: Number(row.offered_price),
        expires_at:
          row.expires_at instanceof Date
            ? row.expires_at.toISOString()
            : String(row.expires_at),
      }));

    const jobs = await fetchJobsListForActor(trx, actor);
    return { profile, offers, jobs };
  });

  if (!data.profile) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Profile unavailable</h1>
        <p className="text-body-md text-secondary">
          No worker profile is configured for this account.
        </p>
      </section>
    );
  }

  return (
    <WorkerDashboard
      initialProfile={data.profile}
      initialOffers={data.offers}
      initialJobs={data.jobs}
      pollIntervalMs={POLL_INTERVAL_MS}
    />
  );
}
