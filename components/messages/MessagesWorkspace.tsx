"use client";

import React, { useState } from "react";
import Link from "next/link";
import { JobStatusBadge } from "@/components/jobs/JobStatusBadge";
import { JobMessageThread } from "@/components/messages/JobMessageThread";
import { EmptyState } from "@/components/ui/EmptyState";
import { MessagesIcon } from "@/components/shell/Icons";
import type { MessageThreadSummaryDto } from "@/lib/api/handlers/messages";
import type { JobStatus } from "@/types/database";

export function MessagesWorkspace({
  threads,
  currentUserId,
  actorRole,
  initialSelectedJobId,
  pollIntervalMs,
}: {
  threads: MessageThreadSummaryDto[];
  currentUserId: string;
  actorRole: "customer" | "worker";
  initialSelectedJobId?: string;
  pollIntervalMs: number;
}) {
  const defaultThread =
    threads.find((t) => t.job_id === initialSelectedJobId) ?? threads[0] ?? null;

  const [selectedJobId, setSelectedJobId] = useState<string | null>(
    defaultThread?.job_id ?? null
  );

  const activeThread =
    threads.find((t) => t.job_id === selectedJobId) ?? defaultThread;

  return (
    <div className="flex flex-col gap-lg">
      <div>
        <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
          Messages
        </h1>
        <p className="text-body-md text-secondary mt-xs">
          In-job communication channels with automatic closure once a job finishes.
        </p>
      </div>

      {threads.length === 0 ? (
        <EmptyState
          icon={<MessagesIcon aria-hidden="true" />}
          title="No active job conversations"
          description="Job chat opens automatically once a worker claims your booking or you are assigned to a job."
          action={
            <Link
              href={actorRole === "customer" ? "/jobs" : "/worker"}
              className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors"
            >
              {actorRole === "customer"
                ? "Go to Your Jobs"
                : "Go to Worker Dashboard"}
            </Link>
          }
        />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-lg items-start">
          <section
            aria-label="Job conversations"
            className="lg:col-span-4 rounded-lg bg-surface p-md border border-border flex flex-col gap-sm"
          >
            <div className="flex items-center justify-between gap-sm border-b border-border pb-sm">
              <h2 className="text-h3 font-semibold text-primary">
                Job Threads
              </h2>
              <span className="text-label-sm font-semibold text-secondary tabular-nums">
                {threads.length}
              </span>
            </div>
            <ul className="flex flex-col gap-sm list-none p-0 m-0">
              {threads.map((thread) => {
                const isSelected = activeThread?.job_id === thread.job_id;
                return (
                  <li key={thread.job_id}>
                    <button
                      type="button"
                      onClick={() => setSelectedJobId(thread.job_id)}
                      aria-current={isSelected ? "true" : undefined}
                      className={`w-full text-left min-h-tap-min p-md rounded-md border flex flex-col gap-xs transition-colors ${
                        isSelected
                          ? "bg-subtle border-primary"
                          : "bg-surface border-border hover:bg-subtle"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-xs">
                        <span className="text-label-lg font-semibold text-primary">
                          {thread.service}
                        </span>
                        <JobStatusBadge status={thread.status as JobStatus} />
                      </div>
                      <span className="text-body-sm text-secondary tabular-nums">
                        {thread.counterparty_name ?? "Counterparty"} · Box{" "}
                        {thread.box_code}
                      </span>
                      {thread.last_message_preview ? (
                        <span className="text-body-sm text-secondary truncate">
                          {thread.last_message_preview}
                        </span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          <div className="lg:col-span-8">
            {activeThread ? (
              <JobMessageThread
                key={activeThread.job_id}
                jobId={activeThread.job_id}
                currentUserId={currentUserId}
                jobTitle={activeThread.service}
                boxCode={activeThread.box_code}
                initialChannelClosedAt={activeThread.channel_closed_at}
                initialCanSend={activeThread.can_send}
                detailHref={
                  actorRole === "customer"
                    ? `/jobs/${activeThread.job_id}`
                    : activeThread.role_in_job === "worker"
                      ? `/worker/jobs/${activeThread.job_id}`
                      : "/worker"
                }
                pollIntervalMs={pollIntervalMs}
              />
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
