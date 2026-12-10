import React from "react";
import Link from "next/link";
import { withActor } from "@/lib/db";
import { getPublicPlatformSettings } from "@/lib/platform-settings";
import { getServerComponentActor } from "@/lib/server-auth";
import {
  BookJobForm,
  type ServiceCatalogItem,
} from "@/components/jobs/BookJobForm";

export const dynamic = "force-dynamic";

export default async function NewJobPage({
  searchParams,
}: {
  searchParams?: Promise<{ q?: string }>;
}) {
  const [actor, settings] = await Promise.all([
    getServerComponentActor(),
    getPublicPlatformSettings(),
  ]);
  const resolvedParams = searchParams ? await searchParams : undefined;
  const initialQuery =
    typeof resolvedParams?.q === "string" ? resolvedParams.q.trim() : "";

  if (!actor) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Sign in required</h1>
        <p className="text-body-md text-secondary">
          You must sign in as a customer before booking a service.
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

  if (actor.role !== "customer") {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Customer account required</h1>
        <p className="text-body-md text-secondary">
          Only customer accounts can book new services.
        </p>
        <Link
          href="/jobs"
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors"
        >
          Back to Jobs
        </Link>
      </section>
    );
  }

  if (settings.maintenance_mode || !settings.bookings_enabled) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Bookings temporarily paused</h1>
        <p className="text-body-md text-secondary">
          {settings.maintenance_mode
            ? "The platform is currently in maintenance mode. Please check back shortly."
            : "New bookings are currently paused by the company administrator."}
        </p>
        <Link
          href="/jobs"
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors"
        >
          Back to Jobs
        </Link>
      </section>
    );
  }

  const services: ServiceCatalogItem[] = await withActor(actor, async (trx) => {
    const rows = await trx
      .selectFrom("services as s")
      .innerJoin("skills as sk", "sk.id", "s.skill_id")
      .select([
        "s.id",
        "s.name",
        "sk.name as skill_name",
        "s.required_level",
        "s.visit_fee",
        "s.base_rate",
      ])
      .where("s.is_active", "=", true)
      .orderBy("sk.name", "asc")
      .orderBy("s.name", "asc")
      .execute();

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      skill_name: r.skill_name,
      required_level: r.required_level,
      visit_fee: r.visit_fee,
      base_rate: r.base_rate,
    }));
  });

  return (
    <div className="flex flex-col gap-lg">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-md">
        <div>
          <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
            Book a Service
          </h1>
          <p className="text-body-md text-secondary mt-xs">
            Select a rate-card service and share your address to dispatch nearby verified workers.
          </p>
        </div>
        <Link
          href="/jobs"
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle w-full md:w-auto"
        >
          Back to Jobs
        </Link>
      </div>

      <BookJobForm services={services} initialQuery={initialQuery} />
    </div>
  );
}
