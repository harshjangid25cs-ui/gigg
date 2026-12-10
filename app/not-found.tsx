import React from "react";
import Link from "next/link";
import { AlertIcon, ArrowRightIcon } from "@/components/shell/Icons";

export default function NotFound() {
  return (
    <div className="bg-neutral py-xl">
      <section className="rounded-lg bg-surface border border-border p-lg md:p-xl flex flex-col gap-md items-start">
        <span className="inline-flex items-center gap-xs rounded-full bg-warning-container text-on-warning-container px-sm py-xs text-label-sm font-semibold">
          <AlertIcon aria-hidden="true" />
          <span>404 · Page Not Found</span>
        </span>
        <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
          We couldn&apos;t find that page
        </h1>
        <p className="text-body-md text-secondary max-w-[var(--prose-max-width)]">
          The link may have expired or moved. Return to Giggs Home or open your active jobs dashboard.
        </p>
        <div className="flex flex-wrap gap-sm mt-xs w-full sm:w-auto">
          <Link
            href="/"
            className="inline-flex items-center justify-center gap-xs min-h-tap-min px-lg py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container transition-colors w-full sm:w-auto"
          >
            <span>Return Home</span>
            <ArrowRightIcon aria-hidden="true" />
          </Link>
          <Link
            href="/jobs"
            className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors w-full sm:w-auto"
          >
            View My Jobs
          </Link>
        </div>
      </section>
    </div>
  );
}
