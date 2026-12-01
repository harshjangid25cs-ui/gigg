import React from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import * as z from "zod";
import { POLL_INTERVAL_MS } from "@/lib/config";
import { withActor } from "@/lib/db";
import { getServerComponentActor } from "@/lib/server-auth";
import { fetchSafeJobForActor } from "@/lib/api/handlers/jobs";
import { WorkerJobExecution } from "@/components/worker/WorkerJobExecution";

export const dynamic = "force-dynamic";

const idSchema = z.uuid();

export default async function WorkerJobDetailPage({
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
      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Sign in required</h1>
        <p className="text-body-md text-secondary">
          Sign in with an active worker session to view assigned job details.
        </p>
        <Link
          href="/worker"
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold"
        >
          Back to Worker Dashboard
        </Link>
      </section>
    );
  }

  if (actor.role !== "worker") {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Worker access required</h1>
        <p className="text-body-md text-secondary">
          Assigned job execution controls are restricted to worker accounts.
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

  const job = await withActor(actor, async (trx) =>
    fetchSafeJobForActor(trx, actor, id)
  );

  if (!job) {
    notFound();
  }

  return <WorkerJobExecution initialJob={job} pollIntervalMs={POLL_INTERVAL_MS} />;
}
