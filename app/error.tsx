"use client";

import React, { useEffect } from "react";
import Link from "next/link";
import { AlertIcon, ArrowRightIcon } from "@/components/shell/Icons";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[Giggs Error Boundary]", error.digest ?? error.message);
  }, [error]);

  return (
    <div className="bg-neutral py-xl">
      <section className="rounded-lg bg-surface border border-border p-lg md:p-xl flex flex-col gap-md items-start">
        <span className="inline-flex items-center gap-xs rounded-full bg-danger-container text-on-danger-container px-sm py-xs text-label-sm font-semibold">
          <AlertIcon aria-hidden="true" />
          <span>Something went wrong</span>
        </span>
        <h1 className="text-h1 font-bold text-primary">
          Unable to load this screen
        </h1>
        <p className="text-body-md text-secondary max-w-[var(--prose-max-width)]">
          Please try again. Your bookings, payments, and active jobs remain safely saved.
        </p>
        <div className="flex flex-wrap gap-sm mt-xs w-full sm:w-auto">
          <button
            type="button"
            onClick={() => reset()}
            className="inline-flex items-center justify-center gap-xs min-h-tap-min px-lg py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container transition-colors w-full sm:w-auto"
          >
            <span>Try Again</span>
            <ArrowRightIcon aria-hidden="true" />
          </button>
          <Link
            href="/"
            className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors w-full sm:w-auto"
          >
            Return Home
          </Link>
          <Link
            href="/jobs"
            className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors w-full sm:w-auto"
          >
            My Jobs
          </Link>
        </div>
      </section>
    </div>
  );
}
