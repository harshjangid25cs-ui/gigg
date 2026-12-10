"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import { formatRupees } from "@/lib/format";
import { TERMINAL_JOB_STATUSES } from "@/lib/config";
import { JobStatusBadge } from "@/components/jobs/JobStatusBadge";
import { Badge } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import {
  ArrowRightIcon,
  DrivesIcon,
  JobsIcon,
  MapPinIcon,
} from "@/components/shell/Icons";
import type { SafeJobDto } from "@/lib/api/handlers/jobs";

type FilterTab = "all" | "active" | "completed";

export function JobsList({
  jobs,
  isCustomer,
}: {
  jobs: Array<ReturnType<typeof import("@/lib/api/handlers/jobs").formatSafeJobPayload>> | SafeJobDto[];
  isCustomer: boolean;
}) {
  const [filter, setFilter] = useState<FilterTab>("all");

  const counts = useMemo(() => {
    let active = 0;
    let completed = 0;
    for (const job of jobs) {
      if ((TERMINAL_JOB_STATUSES as readonly string[]).includes(job.status)) {
        completed += 1;
      } else {
        active += 1;
      }
    }
    return { all: jobs.length, active, completed };
  }, [jobs]);

  const filteredJobs = useMemo(() => {
    if (filter === "all") return jobs;
    return jobs.filter((job) => {
      const isTerminal = (TERMINAL_JOB_STATUSES as readonly string[]).includes(
        job.status
      );
      return filter === "completed" ? isTerminal : !isTerminal;
    });
  }, [jobs, filter]);

  return (
    <div className="flex flex-col gap-lg">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-md">
        <div>
          <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
            Your Jobs
          </h1>
          <p className="text-body-md text-secondary mt-xs">
            Track active service requests, arrival OTPs, warranty holds, and past bookings.
          </p>
        </div>
        {isCustomer ? (
          <Link
            href="/jobs/new"
            className="inline-flex items-center justify-center gap-xs min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors w-full md:w-auto shrink-0"
          >
            <span>Book a Service</span>
            <ArrowRightIcon aria-hidden="true" />
          </Link>
        ) : (
          <Link
            href="/worker"
            className="inline-flex items-center justify-center gap-xs min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors w-full md:w-auto shrink-0"
          >
            <span>Open Worker Dashboard</span>
            <ArrowRightIcon aria-hidden="true" />
          </Link>
        )}
      </div>

      {jobs.length > 0 ? (
        <div
          role="group"
          aria-label="Filter jobs by status"
          className="flex flex-wrap items-center gap-sm"
        >
          {(
            [
              { id: "all", label: `All (${counts.all})` },
              { id: "active", label: `Active (${counts.active})` },
              { id: "completed", label: `Past (${counts.completed})` },
            ] as const
          ).map((tab) => {
            const selected = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                aria-pressed={selected}
                onClick={() => setFilter(tab.id)}
                className={`inline-flex items-center justify-center min-h-tap-min px-md rounded-md text-label-sm font-semibold tabular-nums transition-colors ${
                  selected
                    ? "bg-primary text-on-primary border border-primary"
                    : "bg-surface text-secondary border border-border hover:text-primary hover:bg-subtle"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      ) : null}

      {jobs.length === 0 ? (
        <EmptyState
          icon={<JobsIcon aria-hidden="true" />}
          title="No bookings yet"
          description="Need a plumber, electrician, or carpenter? Book an on-demand visit with upfront rate-card pricing and a 48-hour warranty reserve."
          action={
            isCustomer ? (
              <Link
                href="/jobs/new"
                className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors"
              >
                Book your first service
              </Link>
            ) : undefined
          }
        />
      ) : filteredJobs.length === 0 ? (
        <EmptyState
          icon={<JobsIcon aria-hidden="true" />}
          title="No jobs match this filter"
          description="Switch back to All to inspect every booking on your account."
          action={
            <button
              type="button"
              onClick={() => setFilter("all")}
              className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle"
            >
              Show all jobs
            </button>
          }
        />
      ) : (
        <ul className="grid grid-cols-1 md:grid-cols-2 gap-md list-none p-0 m-0">
          {filteredJobs.map((job) => {
            const displayAmount = job.final_price ?? job.base_price;
            return (
              <li key={job.id}>
                <article className="rounded-lg bg-surface border border-border overflow-hidden flex flex-col justify-between h-full">
                  <div className="p-md md:p-lg flex flex-col gap-sm">
                    <div className="flex flex-wrap items-center justify-between gap-sm">
                      <JobStatusBadge status={job.status} />
                      {job.drive_id ? (
                        <Badge variant="brand" icon={<DrivesIcon aria-hidden="true" />}>
                          Drive Job
                        </Badge>
                      ) : null}
                    </div>

                    <div className="flex flex-col gap-xs pt-xs">
                      <h2 className="text-h3 font-semibold text-primary">
                        {job.service}
                      </h2>
                      <p className="text-label-sm text-secondary tabular-nums">
                        Ref: {job.box_code}
                      </p>
                    </div>

                    {job.service_address ? (
                      <p className="text-body-sm text-secondary flex items-start gap-xs">
                        <span className="shrink-0 mt-xs">
                          <MapPinIcon aria-hidden="true" />
                        </span>
                        <span className="break-words">{job.service_address}</span>
                      </p>
                    ) : null}
                  </div>

                  <div className="bg-subtle border-t border-border px-md md:px-lg py-sm flex items-center justify-between gap-md">
                    <div className="flex flex-col">
                      <span className="text-label-sm text-secondary">
                        {job.final_price ? "Final Total" : "Base Rate"}
                      </span>
                      <span className="text-money font-bold text-primary tabular-nums">
                        {formatRupees(displayAmount)}
                      </span>
                    </div>
                    <Link
                      href={isCustomer ? `/jobs/${job.id}` : `/worker/jobs/${job.id}`}
                      className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-neutral transition-colors shrink-0"
                    >
                      <span>View details</span>
                      <ArrowRightIcon aria-hidden="true" />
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
