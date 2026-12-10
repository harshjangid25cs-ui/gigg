import React from "react";
import Link from "next/link";
import { withActor } from "@/lib/db";
import { getPublicPlatformSettings } from "@/lib/platform-settings";
import { getServerComponentActor } from "@/lib/server-auth";
import {
  fetchAdminDrivesWorkspaceData,
  fetchCustomerDrivesWorkspaceData,
} from "@/lib/api/handlers/societies";
import { fetchOpenDrivesForWorker } from "@/lib/api/handlers/drives";
import { CustomerDrivesView } from "@/components/drives/CustomerDrivesView";
import { AdminDrivesView } from "@/components/drives/AdminDrivesView";
import { WorkerDrivesView } from "@/components/drives/WorkerDrivesView";

export const dynamic = "force-dynamic";

export default async function DrivesPage({
  searchParams,
}: {
  searchParams: Promise<{ societyId?: string; flatId?: string }>;
}) {
  const [actor, settings] = await Promise.all([
    getServerComponentActor(),
    getPublicPlatformSettings(),
  ]);
  const pollIntervalMs = settings.poll_interval_ms;

  if (!actor) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Sign in required</h1>
        <p className="text-body-md text-secondary">
          Please sign in with an active session to view society drives and memberships.
        </p>
        <div className="flex flex-wrap gap-sm">
          <Link
            href="/login"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors"
          >
            Sign in with WhatsApp OTP
          </Link>
          <Link
            href="/"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors"
          >
            Return home
          </Link>
        </div>
      </section>
    );
  }

  if (actor.role === "customer") {
    const query = await searchParams;
    const data = await withActor(actor, async (trx) =>
      fetchCustomerDrivesWorkspaceData(trx)
    );

    return (
      <CustomerDrivesView
        initialMemberships={data.memberships}
        initialDrives={data.collectingDrives}
        prefillSocietyId={query.societyId}
        prefillFlatId={query.flatId}
        pollIntervalMs={pollIntervalMs}
      />
    );
  }

  if (actor.role === "society_admin") {
    const data = await withActor(actor, async (trx) =>
      fetchAdminDrivesWorkspaceData(trx, actor)
    );

    return (
      <AdminDrivesView
        initialData={data}
        pollIntervalMs={pollIntervalMs}
      />
    );
  }

  if (actor.role === "worker") {
    const openDrives = await withActor(actor, async (trx) =>
      fetchOpenDrivesForWorker(trx)
    );

    return (
      <WorkerDrivesView
        initialOpenDrives={openDrives}
        pollIntervalMs={pollIntervalMs}
      />
    );
  }

  return (
    <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
      <h1 className="text-h1 font-bold text-primary">Society Drives</h1>
      <p className="text-body-md text-secondary">
        Drives are scoped to customers, society admins, and verified workers.
      </p>
    </section>
  );
}
