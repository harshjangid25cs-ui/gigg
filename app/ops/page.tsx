import React from "react";
import Link from "next/link";
import { ForbiddenRoleError } from "@/lib/auth";
import { withLiveSuperAdminActor } from "@/lib/api/admin-auth";
import { getServerComponentActor } from "@/lib/server-auth";
import { fetchOpsConsoleWorkspaceData } from "@/lib/api/handlers/ops";
import { OpsConsole } from "@/components/ops/OpsConsole";

export const dynamic = "force-dynamic";

export default async function OpsPage() {
  const actor = await getServerComponentActor();

  if (!actor) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Sign in required</h1>
        <p className="text-body-md text-secondary">
          Please sign in with an operations administrator session to open the Ops console.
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

  if (actor.role !== "super_admin") {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Access restricted</h1>
        <p className="text-body-md text-secondary">
          Operations console queues are restricted strictly to super_admin accounts.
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

  let data: Awaited<ReturnType<typeof fetchOpsConsoleWorkspaceData>>;
  try {
    data = await withLiveSuperAdminActor(actor, (trx) =>
      fetchOpsConsoleWorkspaceData(trx)
    );
  } catch (err) {
    if (err instanceof ForbiddenRoleError) {
      return (
        <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
          <h1 className="text-h1 font-bold text-primary">Access restricted</h1>
          <p className="text-body-md text-secondary">
            Operations console queues are restricted strictly to super_admin accounts.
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
    throw err;
  }

  return (
    <OpsConsole
      initialClaims={data.claims}
      initialDisputes={data.disputes}
      initialIncidents={data.incidents}
    />
  );
}
