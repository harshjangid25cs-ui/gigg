"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { formatRupeesFromPaise } from "@/lib/format";
import { AlertIcon, CheckIcon, ShieldIcon } from "@/components/shell/Icons";
import { Badge } from "@/components/ui/Badge";
import { KpiCard } from "@/components/ui/KpiCard";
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

function getInitials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "G";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function membershipBadgeClass(status: MembershipStatus): string {
  switch (status) {
    case "approved":
      return "bg-success-container text-on-success-container border border-success";
    case "pending":
      return "bg-warning-container text-on-warning-container border border-warning";
    default:
      return "bg-danger-container text-on-danger-container border border-danger";
  }
}

function kycBadgeClass(status: KycStatus): string {
  switch (status) {
    case "verified":
      return "bg-success text-on-success border border-success";
    case "pending":
      return "bg-warning-container text-on-warning-container border border-warning";
    case "rejected":
      return "bg-danger-container text-on-danger-container border border-danger";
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
    <div className="flex flex-col gap-lg">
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
          className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md border text-label-lg font-semibold w-full md:w-auto transition-colors ${
            signingOut
              ? "bg-disabled text-on-disabled border-border cursor-not-allowed"
              : "bg-surface text-danger border-danger hover:bg-danger-container"
          }`}
        >
          {signingOut ? "Signing out..." : "Sign Out"}
        </button>
      </div>

      {signOutError ? (
        <div
          role="alert"
          className="rounded-md bg-danger-container text-on-danger-container p-md border border-danger text-body-sm font-semibold flex items-center gap-xs"
        >
          <AlertIcon aria-hidden="true" />
          <span>{signOutError}</span>
        </div>
      ) : null}

      {data.needsOnboarding ? (
        <div className="rounded-lg bg-warning-container text-on-warning-container p-md border border-warning flex flex-wrap items-center justify-between gap-md">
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
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
        <div className="flex flex-wrap items-center justify-between gap-md">
          <div className="flex items-center gap-md min-w-0">
            <span
              aria-hidden="true"
              className="w-tap-min h-tap-min rounded-full bg-primary text-on-primary font-bold text-h3 inline-flex items-center justify-center shrink-0"
            >
              {getInitials(data.fullName)}
            </span>
            <div className="min-w-0">
              <h2 className="text-h2 font-semibold text-primary break-words">
                {data.fullName}
              </h2>
              <p className="text-body-sm text-secondary mt-xs tabular-nums">
                Verified WhatsApp Phone:{" "}
                <span className="font-semibold text-primary">
                  {data.maskedPhone}
                </span>
              </p>
            </div>
          </div>

          <Badge
            variant={
              data.role === "super_admin"
                ? "obsidian"
                : data.role === "society_admin"
                  ? "brand"
                  : "success"
            }
            icon={<ShieldIcon aria-hidden="true" />}
          >
            {roleLabel(data.role)}
          </Badge>
        </div>

        <p className="text-body-sm text-secondary">
          Member since {data.memberSinceLabel}
        </p>
      </section>

      {/* Customer Section */}
      {data.role === "customer" && data.customerSummary ? (
        <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
          <div className="flex flex-wrap items-center justify-between gap-sm">
            <h2 className="text-h2 font-semibold text-primary">
              Customer Activity &amp; Societies
            </h2>
            <span className="text-body-sm text-secondary tabular-nums">
              Total bookings:{" "}
              <strong className="text-primary">
                {data.customerSummary.totalJobs}
              </strong>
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
                  className="rounded-md bg-subtle p-md border border-border flex flex-wrap items-center justify-between gap-sm"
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
              className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle w-full md:w-auto"
            >
              View Society Drives
            </Link>
          </div>
        </section>
      ) : null}

      {/* Worker Section */}
      {data.role === "worker" && data.workerSummary ? (
        <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
          <div className="flex flex-wrap items-center justify-between gap-sm">
            <h2 className="text-h2 font-semibold text-primary">
              Worker Verification &amp; Earnings
            </h2>
            <span
              className={`rounded-full px-sm py-xs text-label-sm font-semibold inline-flex items-center gap-xs uppercase ${kycBadgeClass(data.workerSummary.kycStatus)}`}
            >
              <CheckIcon aria-hidden="true" />
              <span>KYC: {data.workerSummary.kycStatus}</span>
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-md">
            <KpiCard
              label="Settled Payouts"
              value={formatRupeesFromPaise(data.workerSummary.paidEarningsPaise)}
            />
            <KpiCard
              label="Customer Rating"
              value={
                data.workerSummary.ratingCount > 0
                  ? `${data.workerSummary.avgRating.toFixed(1)} (${data.workerSummary.ratingCount})`
                  : "Unrated (0)"
              }
            />
            <KpiCard
              label="Aadhaar Reference"
              value={
                data.workerSummary.aadhaarLast4
                  ? `•••• ${data.workerSummary.aadhaarLast4}`
                  : "Not submitted"
              }
            />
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
                    className="rounded-md bg-subtle p-sm border border-border flex flex-wrap items-center justify-between gap-sm"
                  >
                    <span className="text-body-sm font-semibold text-primary tabular-nums">
                      {acct.accountType.toUpperCase()} · {acct.maskedDestination}
                    </span>
                    <span
                      className={`rounded-full px-sm py-xs text-label-sm font-semibold ${
                        acct.isVerified
                          ? "bg-success-container text-on-success-container border border-success"
                          : "bg-warning-container text-on-warning-container border border-warning"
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
        <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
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
                  className="rounded-md bg-subtle p-md border border-border"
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
              Manage Drives &amp; Members
            </Link>
          </div>
        </section>
      ) : null}

      {/* Super Admin Section */}
      {data.role === "super_admin" ? (
        <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md items-start">
          <h2 className="text-h2 font-semibold text-primary">
            Company &amp; Operations Administration
          </h2>
          <p className="text-body-md text-secondary">
            Configure live webapp settings, services, worker KYC, roles, and societies in Company Admin, or handle claims and disputes in Ops Console.
          </p>
          <div className="flex flex-wrap gap-sm w-full md:w-auto">
            <Link
              href="/admin"
              className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container w-full md:w-auto"
            >
              Open Company Admin
            </Link>
            <Link
              href="/ops"
              className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle w-full md:w-auto"
            >
              Open Ops Console
            </Link>
          </div>
        </section>
      ) : null}

      {/* Policies & Support */}
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-sm">
        <h2 className="text-h3 font-semibold text-primary">
          Support &amp; Policies
        </h2>
        <div className="flex flex-wrap gap-sm">
          <Link
            href="/privacy"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-subtle transition-colors"
          >
            Privacy Policy
          </Link>
          <Link
            href="/terms"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-subtle transition-colors"
          >
            Terms of Service
          </Link>
          <Link
            href="/refund-policy"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-subtle transition-colors"
          >
            Refund &amp; Warranty Policy
          </Link>
          <Link
            href="/contact"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-subtle transition-colors"
          >
            Support &amp; Contact
          </Link>
        </div>
      </section>
    </div>
  );
}
