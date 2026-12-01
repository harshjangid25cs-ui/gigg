import React from "react";
import Link from "next/link";
import { withActor } from "@/lib/db";
import { getServerComponentActor } from "@/lib/server-auth";
import { fetchJobsListForActor } from "@/lib/api/handlers/jobs";
import { JobsList } from "@/components/jobs/JobsList";

export const dynamic = "force-dynamic";

export default async function JobsPage() {
  const actor = await getServerComponentActor();

  if (!actor) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Sign in required</h1>
        <p className="text-body-md text-secondary">
          Please sign in with an active customer or worker session to view your jobs.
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

  if (actor.role !== "customer" && actor.role !== "worker") {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Jobs unavailable</h1>
        <p className="text-body-md text-secondary">
          This view is for customers and workers.
        </p>
      </section>
    );
  }

  const jobs = await withActor(actor, async (trx) =>
    fetchJobsListForActor(trx, actor)
  );

  return <JobsList jobs={jobs} isCustomer={actor.role === "customer"} />;
}
