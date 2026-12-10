import React from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import * as z from "zod";
import { withActor } from "@/lib/db";
import { getPublicPlatformSettings } from "@/lib/platform-settings";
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
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Sign in required</h1>
        <p className="text-body-md text-secondary">
          Sign in with an active worker session to view assigned job details.
        </p>
        <div className="flex flex-wrap gap-sm">
          <Link
            href="/login"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors"
          >
            Sign in with WhatsApp OTP
          </Link>
          <Link
            href="/worker"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors"
          >
            Back to Worker Dashboard
          </Link>
        </div>
      </section>
    );
  }

  if (actor.role !== "worker") {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Worker access required</h1>
        <p className="text-body-md text-secondary">
          Assigned job execution controls are restricted to worker accounts.
        </p>
        <Link
          href="/jobs"
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors"
        >
          Go to Jobs
        </Link>
      </section>
    );
  }

  const [job, settings] = await Promise.all([
    withActor(actor, async (trx) => fetchSafeJobForActor(trx, actor, id)),
    getPublicPlatformSettings(),
  ]);

  if (!job) {
    notFound();
  }

  return (
    <WorkerJobExecution
      initialJob={job}
      pollIntervalMs={settings.poll_interval_ms}
    />
  );
}
