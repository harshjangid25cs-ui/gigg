import React from "react";
import Link from "next/link";
import { withActor } from "@/lib/db";
import { getPublicPlatformSettings } from "@/lib/platform-settings";
import { getServerComponentActor } from "@/lib/server-auth";
import { fetchMessagesInboxForActor } from "@/lib/api/handlers/messages";
import { MessagesWorkspace } from "@/components/messages/MessagesWorkspace";

export const dynamic = "force-dynamic";

export default async function MessagesPage({
  searchParams,
}: {
  searchParams: Promise<{ jobId?: string }>;
}) {
  const actor = await getServerComponentActor();

  if (!actor) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Sign in required</h1>
        <p className="text-body-md text-secondary">
          Please sign in to read and send messages on your active service jobs.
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

  if (actor.role !== "customer" && actor.role !== "worker") {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
        <h1 className="text-h1 font-bold text-primary">Access restricted</h1>
        <p className="text-body-md text-secondary">
          In-job messaging is private to the booking customer and assigned worker.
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

  const query = await searchParams;
  const [threads, settings] = await Promise.all([
    withActor(actor, async (trx) => fetchMessagesInboxForActor(trx, actor)),
    getPublicPlatformSettings(),
  ]);

  return (
    <MessagesWorkspace
      threads={threads}
      currentUserId={actor.userId}
      actorRole={actor.role}
      initialSelectedJobId={query.jobId}
      pollIntervalMs={settings.poll_interval_ms}
    />
  );
}
