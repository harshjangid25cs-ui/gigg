"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { formatRupeesFromPaise } from "@/lib/format";
import { AlertIcon, CheckIcon, ShieldIcon } from "@/components/shell/Icons";
import type { AppRole, KycStatus, MembershipStatus } from "@/types/database";

export type ProfilePageData = {
  id: string;
  fullName: string;
  maskedPhone: string;
  role: AppRole;
  needsOnboarding: boolean;
  memberSinceLabel: string;
  customerSummary?: {
    totalJobs: number;
    memberships: Array<{
      id: string;
      societyName: string;
      flatLabel: string;
      status: MembershipStatus;
    }>;
  };
  workerSummary?: {
    kycStatus: KycStatus;
    isAvailable: boolean;
    aadhaarLast4: string | null;
    avgRating: number;
    ratingCount: number;
    paidEarningsPaise: number;
    payoutAccounts: Array<{
      id: string;
      accountType: string;
      maskedDestination: string;
      isDefault: boolean;
      isVerified: boolean;
    }>;
  };
  societyAdminSummary?: {
    societies: Array<{
      id: string;
      name: string;
      address: string;
    }>;
  };
};

function roleLabel(role: AppRole): string {
  switch (role) {
    case "customer":
      return "Customer";
    case "worker":
      return "Service Worker";
    case "society_admin":
      return "Society Admin";
    case "super_admin":
      return "Operations Admin";
  }
}

function membershipBadgeClass(status: MembershipStatus): string {
  switch (status) {
    case "approved":
      return "bg-success-container text-on-success-container";
    case "pending":
      return "bg-warning-container text-on-warning-container";
    default:
      return "bg-danger-container text-on-danger-container";
  }
}

function kycBadgeClass(status: KycStatus): string {
  switch (status) {
    case "verified":
      return "bg-success text-on-success";
    case "pending":
      return "bg-warning-container text-on-warning-container";
    case "rejected":
      return "bg-danger-container text-on-danger-container";
  }
}

export function ProfileView({ data }: { data: ProfilePageData }) {
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    try {
      const res = await fetch("/api/auth/logout", {
        method: "POST",
        cache: "no-store",
      });
      if (!res.ok) {
        setSignOutError("Could not complete sign out. Please try again.");
        setSigningOut(false);
        return;
      }
      router.push("/login");
      router.refresh();
    } catch {
      setSignOutError("Network error while signing out. Please try again.");
      setSigningOut(false);
    }
  }

  return (
    <div className="flex flex-col gap-md">
      <div className="flex flex-wrap items-center justify-between gap-md">
        <div>
          <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
            Your Profile
          </h1>
          <p className="text-body-md text-secondary mt-xs">
            Account identity, verification status, and role shortcuts.
          </p>
        </div>

        <button
          type="button"
          disabled={signingOut}
          onClick={() => void handleSignOut()}
          className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md border-[1px] text-label-lg font-semibold w-full md:w-auto ${
            signingOut
              ? "bg-disabled text-on-disabled border-border cursor-not-allowed"
              : "bg-surface text-danger border-border hover:bg-neutral"
          }`}
        >
          {signingOut ? "Signing out..." : "Sign Out"}
        </button>
      </div>

      {signOutError ? (
        <div
          role="alert"
          className="rounded-md bg-danger-container text-on-danger-container p-md border-[1px] border-danger text-body-sm font-semibold flex items-center gap-xs"
        >
          <AlertIcon aria-hidden="true" />
          <span>{signOutError}</span>
        </div>
      ) : null}

      {data.needsOnboarding ? (
        <div className="rounded-lg bg-warning-container text-on-warning-container p-md border-[1px] border-border flex flex-wrap items-center justify-between gap-md">
          <div className="flex flex-col gap-xs">
            <span className="text-h3 font-semibold">
              Finish account setup
            </span>
            <span className="text-body-sm">
              Set your display name and choose whether you are booking or providing services.
            </span>
          </div>
          <Link
            href="/onboarding"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container"
          >
            Complete Setup
          </Link>
        </div>
      ) : null}

      {/* Account Identity */}
      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
        <div className="flex flex-wrap items-center justify-between gap-sm">
          <div>
            <h2 className="text-h2 font-semibold text-primary">
              {data.fullName}
            </h2>
            <p className="text-body-sm text-secondary mt-xs">
              Verified WhatsApp Phone: <span className="font-semibold text-primary">{data.maskedPhone}</span>
            </p>
          </div>
          <span className="rounded-full bg-success-container text-on-success-container px-sm py-xs text-label-sm font-semibold inline-flex items-center gap-xs">
            <ShieldIcon aria-hidden="true" />
            <span>{roleLabel(data.role)}</span>
          </span>
        </div>

        <p className="text-body-sm text-secondary">
          Member since {data.memberSinceLabel}
        </p>
      </section>

      {/* Customer Section */}
      {data.role === "customer" && data.customerSummary ? (
        <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
          <div className="flex flex-wrap items-center justify-between gap-sm">
            <h2 className="text-h2 font-semibold text-primary">
              Customer Activity & Societies
            </h2>
            <span className="text-body-sm text-secondary">
              Total bookings: <strong className="text-primary">{data.customerSummary.totalJobs}</strong>
            </span>
          </div>

          {data.customerSummary.memberships.length === 0 ? (
            <p className="text-body-md text-secondary">
              No residential society memberships requested yet.
            </p>
          ) : (
            <ul className="flex flex-col gap-sm list-none p-0 m-0">
              {data.customerSummary.memberships.map((m) => (
                <li
                  key={m.id}
                  className="rounded-md bg-neutral p-md border-[1px] border-border flex flex-wrap items-center justify-between gap-sm"
                >
                  <div>
                    <div className="text-body-md font-semibold text-primary">
                      {m.societyName}
                    </div>
                    <div className="text-body-sm text-secondary">
                      Flat {m.flatLabel}
                    </div>
                  </div>
                  <span
                    className={`rounded-full px-sm py-xs text-label-sm font-semibold uppercase ${membershipBadgeClass(m.status)}`}
                  >
                    {m.status}
                  </span>
                </li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap gap-sm">
            <Link
              href="/jobs/new"
              className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container w-full md:w-auto"
            >
              Book a Service
            </Link>
            <Link
              href="/drives"
              className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold hover:bg-neutral w-full md:w-auto"
            >
              View Society Drives
            </Link>
          </div>
        </section>
      ) : null}

      {/* Worker Section */}
      {data.role === "worker" && data.workerSummary ? (
        <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
          <div className="flex flex-wrap items-center justify-between gap-sm">
            <h2 className="text-h2 font-semibold text-primary">
              Worker Verification & Earnings
            </h2>
            <span
              className={`rounded-full px-sm py-xs text-label-sm font-semibold inline-flex items-center gap-xs uppercase ${kycBadgeClass(data.workerSummary.kycStatus)}`}
            >
              <CheckIcon aria-hidden="true" />
              <span>KYC: {data.workerSummary.kycStatus}</span>
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-md">
            <div className="rounded-md bg-neutral p-md border-[1px] border-border">
              <div className="text-body-sm text-secondary">Settled Payouts</div>
              <div className="text-money font-bold text-primary mt-xs">
                {formatRupeesFromPaise(data.workerSummary.paidEarningsPaise)}
              </div>
            </div>

            <div className="rounded-md bg-neutral p-md border-[1px] border-border">
              <div className="text-body-sm text-secondary">Customer Rating</div>
              <div className="text-h2 font-semibold text-primary mt-xs">
                {data.workerSummary.ratingCount > 0
                  ? `${data.workerSummary.avgRating.toFixed(1)} (${data.workerSummary.ratingCount})`
                  : "Unrated (0)"}
              </div>
            </div>

            <div className="rounded-md bg-neutral p-md border-[1px] border-border">
              <div className="text-body-sm text-secondary">Aadhaar Reference</div>
              <div className="text-body-md font-semibold text-primary mt-xs">
                {data.workerSummary.aadhaarLast4
                  ? `•••• •••• ${data.workerSummary.aadhaarLast4}`
                  : "Not submitted"}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-xs">
            <h3 className="text-h3 font-semibold text-primary">
              Payout Accounts
            </h3>
            {data.workerSummary.payoutAccounts.length === 0 ? (
              <p className="text-body-sm text-secondary">
                No verified payout account on file yet.
              </p>
            ) : (
              <ul className="flex flex-col gap-xs list-none p-0 m-0">
                {data.workerSummary.payoutAccounts.map((acct) => (
                  <li
                    key={acct.id}
                    className="rounded-md bg-neutral p-sm border-[1px] border-border flex flex-wrap items-center justify-between gap-sm"
                  >
                    <span className="text-body-sm font-semibold text-primary">
                      {acct.accountType.toUpperCase()} · {acct.maskedDestination}
                    </span>
                    <span
                      className={`rounded-full px-sm py-xs text-label-sm font-semibold ${
                        acct.isVerified
                          ? "bg-success-container text-on-success-container"
                          : "bg-warning-container text-on-warning-container"
                      }`}
                    >
                      {acct.isVerified ? "Verified" : "Pending"}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <Link
              href="/worker"
              className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container w-full md:w-auto"
            >
              Open Worker Dashboard
            </Link>
          </div>
        </section>
      ) : null}

      {/* Society Admin Section */}
      {data.role === "society_admin" && data.societyAdminSummary ? (
        <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
          <h2 className="text-h2 font-semibold text-primary">
            Managed Societies
          </h2>
          {data.societyAdminSummary.societies.length === 0 ? (
            <p className="text-body-md text-secondary">
              No societies currently assigned to this admin account.
            </p>
          ) : (
            <ul className="flex flex-col gap-sm list-none p-0 m-0">
              {data.societyAdminSummary.societies.map((soc) => (
                <li
                  key={soc.id}
                  className="rounded-md bg-neutral p-md border-[1px] border-border"
                >
                  <div className="text-body-md font-semibold text-primary">
                    {soc.name}
                  </div>
                  <div className="text-body-sm text-secondary">{soc.address}</div>
                </li>
              ))}
            </ul>
          )}
          <div>
            <Link
              href="/drives"
              className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container w-full md:w-auto"
            >
              Manage Drives & Members
            </Link>
          </div>
        </section>
      ) : null}

      {/* Super Admin Section */}
      {data.role === "super_admin" ? (
        <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md items-start">
          <h2 className="text-h2 font-semibold text-primary">
            Operations Administration
          </h2>
          <p className="text-body-md text-secondary">
            Manage warranty claims, disputes, incidents, and WhatsApp OTP worker connectivity.
          </p>
          <Link
            href="/ops"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container w-full md:w-auto"
          >
            Open Ops Console
          </Link>
        </section>
      ) : null}
    </div>
  );
}
