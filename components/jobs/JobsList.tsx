import React from "react";
import Link from "next/link";
import { formatRupees } from "@/lib/format";
import { JobStatusBadge } from "@/components/jobs/JobStatusBadge";
import type { SafeJobDto } from "@/lib/api/handlers/jobs";

export function JobsList({
  jobs,
  isCustomer,
}: {
  jobs: Array<ReturnType<typeof import("@/lib/api/handlers/jobs").formatSafeJobPayload>> | SafeJobDto[];
  isCustomer: boolean;
}) {
  return (
    <div className="flex flex-col gap-lg">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-md">
        <div>
          <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
            Your Jobs
          </h1>
          <p className="text-body-md text-secondary mt-xs">
            Track active service requests, assigned workers, and past bookings.
          </p>
        </div>
        {isCustomer ? (
          <Link
            href="/jobs/new"
            className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors w-full md:w-auto"
          >
            Book a Service
          </Link>
        ) : (
          <Link
            href="/worker"
            className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors w-full md:w-auto"
          >
            Open Worker Dashboard
          </Link>
        )}
      </div>

      {jobs.length === 0 ? (
        <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md items-start">
          <h2 className="text-h2 font-semibold text-primary">
            No bookings yet
          </h2>
          <p className="text-body-md text-secondary">
            Need a plumber, electrician, or carpenter? Book an on-demand visit with upfront rate-card pricing.
          </p>
          {isCustomer ? (
            <Link
              href="/jobs/new"
              className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors w-full md:w-auto"
            >
              Book your first service
            </Link>
          ) : null}
        </section>
      ) : (
        <ul className="grid grid-cols-1 md:grid-cols-2 gap-md list-none p-0 m-0">
          {jobs.map((job) => {
            const displayAmount = job.final_price ?? job.base_price;
            return (
              <li key={job.id}>
                <article className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
                  <div className="flex flex-wrap items-center justify-between gap-sm">
                    <h2 className="text-h3 font-semibold text-primary">
                      {job.service}
                    </h2>
                    <JobStatusBadge status={job.status} />
                  </div>

                  <p className="text-body-sm text-secondary">
                    Code: {job.box_code}
                    {job.service_address ? ` · ${job.service_address}` : ""}
                  </p>

                  <div className="h-[1px] bg-border" />

                  <div className="flex items-center justify-between gap-md">
                    <span className="text-money font-bold text-primary tabular-nums">
                      {formatRupees(displayAmount)}
                    </span>
                    <Link
                      href={isCustomer ? `/jobs/${job.id}` : `/worker/jobs/${job.id}`}
                      className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold hover:bg-neutral transition-colors"
                    >
                      View details
                    </Link>
                  </div>
                </article>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
