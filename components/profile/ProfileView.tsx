"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { formatRupeesFromPaise } from "@/lib/format";
import { AlertIcon, CheckIcon, ShieldIcon } from "@/components/shell/Icons";
import { Badge } from "@/components/ui/Badge";
import { KpiCard } from "@/components/ui/KpiCard";
import type { AppRole, KycStatus, MembershipStatus } from "@/types/database";

export type ProfilePayoutAccountDto = {
  id: string;
  accountType: string;
  upiVpa: string | null;
  accountHolderName: string | null;
  accountLast4: string | null;
  maskedDestination: string;
  isDefault: boolean;
  isVerified: boolean;
};

export type ProfilePageData = {
  id: string;
  fullName: string;
  maskedPhone: string;
  role: AppRole;
  needsOnboarding: boolean;
  memberSinceLabel: string;
  payoutAccounts?: ProfilePayoutAccountDto[];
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

  const initialAccounts: ProfilePayoutAccountDto[] =
    data.payoutAccounts ??
    (data.workerSummary?.payoutAccounts ?? []).map((acct) => ({
      id: acct.id,
      accountType: acct.accountType,
      upiVpa: null,
      accountHolderName: null,
      accountLast4: null,
      maskedDestination: acct.maskedDestination,
      isDefault: acct.isDefault,
      isVerified: acct.isVerified,
    }));

  const [payoutAccounts, setPayoutAccounts] =
    useState<ProfilePayoutAccountDto[]>(initialAccounts);
  const [holderName, setHolderName] = useState(data.fullName);
  const [upiVpa, setUpiVpa] = useState("");
  const [accountLast4, setAccountLast4] = useState("");
  const [savingPayout, setSavingPayout] = useState(false);
  const [payoutError, setPayoutError] = useState<string | null>(null);
  const [payoutSuccess, setPayoutSuccess] = useState<string | null>(null);

  async function handleSavePayoutAccount(
    e: React.FormEvent<HTMLFormElement>
  ) {
    e.preventDefault();
    if (savingPayout) return;
    setSavingPayout(true);
    setPayoutError(null);
    setPayoutSuccess(null);

    try {
      const payload: {
        account_holder_name: string;
        upi_vpa?: string;
        account_last4?: string;
      } = {
        account_holder_name: holderName.trim(),
      };
      if (upiVpa.trim()) {
        payload.upi_vpa = upiVpa.trim();
      }
      if (accountLast4.trim()) {
        payload.account_last4 = accountLast4.trim();
      }

      const res = await fetch("/api/payout-accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const body = (await res.json()) as {
        account?: {
          id: string;
          account_type: string;
          upi_vpa: string | null;
          account_holder_name: string | null;
          account_last4: string | null;
          is_default: boolean;
          is_verified: boolean;
        };
        error?: { message?: string };
      };

      if (!res.ok || !body.account) {
        setPayoutError(
          body.error?.message ?? "Could not save payout account."
        );
        return;
      }

      const saved = body.account;
      const mapped: ProfilePayoutAccountDto = {
        id: saved.id,
        accountType: saved.account_type,
        upiVpa: saved.upi_vpa,
        accountHolderName: saved.account_holder_name,
        accountLast4: saved.account_last4,
        maskedDestination: saved.upi_vpa
          ? saved.upi_vpa
          : saved.account_last4
            ? `••••${saved.account_last4}`
            : "Account on file",
        isDefault: saved.is_default,
        isVerified: saved.is_verified,
      };

      setPayoutAccounts((prev) => [
        mapped,
        ...prev.map((p) => ({ ...p, isDefault: false })),
      ]);
      setUpiVpa("");
      setAccountLast4("");
      setPayoutSuccess(
        "Payout account saved as default. Super Admin verification is pending."
      );
      router.refresh();
    } catch {
      setPayoutError("Network error while saving payout account.");
    } finally {
      setSavingPayout(false);
    }
  }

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

      {/* Payout Account Section (Worker & Society Admin) */}
      {data.role === "worker" || data.role === "society_admin" ? (
        <section
          aria-labelledby="payout-accounts-heading"
          className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md"
        >
          <div className="flex flex-col gap-xs">
            <h2
              id="payout-accounts-heading"
              className="text-h2 font-semibold text-primary"
            >
              Payout Accounts
            </h2>
            <p className="text-body-sm text-secondary">
              Submit your UPI VPA (or last 4 bank digits) for settlement payouts. Super Admin verifies new accounts before disbursement.
            </p>
          </div>

          {payoutAccounts.length === 0 ? (
            <p className="text-body-sm text-secondary">
              No payout account added yet. Add your UPI VPA below to receive payouts.
            </p>
          ) : (
            <ul className="flex flex-col gap-xs list-none p-0 m-0">
              {payoutAccounts.map((acct) => (
                <li
                  key={acct.id}
                  className="rounded-md bg-subtle p-sm border border-border flex flex-wrap items-center justify-between gap-sm"
                >
                  <div className="flex flex-col gap-xs min-w-0">
                    <span className="text-body-sm font-semibold text-primary tabular-nums break-words">
                      {acct.accountType.toUpperCase()} · {acct.maskedDestination}
                    </span>
                    {acct.accountHolderName ? (
                      <span className="text-label-sm text-secondary">
                        Holder: {acct.accountHolderName}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-xs">
                    {acct.isDefault ? (
                      <Badge variant="neutral">Default</Badge>
                    ) : null}
                    <Badge variant={acct.isVerified ? "success" : "warning"}>
                      {acct.isVerified ? "Verified" : "Pending Verification"}
                    </Badge>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {payoutError ? (
            <div
              role="alert"
              className="rounded-md bg-danger-container text-on-danger-container p-sm border border-danger text-body-sm font-semibold flex items-center gap-xs"
            >
              <AlertIcon aria-hidden="true" />
              <span>{payoutError}</span>
            </div>
          ) : null}

          {payoutSuccess ? (
            <div
              role="status"
              className="rounded-md bg-success-container text-on-success-container p-sm border border-success text-body-sm font-semibold flex items-center gap-xs"
            >
              <CheckIcon aria-hidden="true" />
              <span>{payoutSuccess}</span>
            </div>
          ) : null}

          <form
            onSubmit={(e) => void handleSavePayoutAccount(e)}
            className="grid grid-cols-1 md:grid-cols-3 gap-sm items-end pt-sm border-t border-border"
          >
            <div className="flex flex-col gap-xs">
              <label
                htmlFor="payout-holder-name"
                className="text-label-sm font-semibold text-primary"
              >
                Account Holder Name
              </label>
              <input
                id="payout-holder-name"
                name="account_holder_name"
                type="text"
                required
                minLength={2}
                maxLength={120}
                value={holderName}
                onChange={(e) => setHolderName(e.target.value)}
                placeholder="Name on bank/UPI"
                className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
              />
            </div>

            <div className="flex flex-col gap-xs">
              <label
                htmlFor="payout-upi-vpa"
                className="text-label-sm font-semibold text-primary"
              >
                UPI VPA
              </label>
              <input
                id="payout-upi-vpa"
                name="upi_vpa"
                type="text"
                value={upiVpa}
                onChange={(e) => setUpiVpa(e.target.value)}
                placeholder="e.g. name@okaxis"
                className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
              />
            </div>

            <div className="flex flex-col gap-xs">
              <label
                htmlFor="payout-last4"
                className="text-label-sm font-semibold text-primary"
              >
                Bank Last 4 Digits (optional)
              </label>
              <input
                id="payout-last4"
                name="account_last4"
                type="text"
                inputMode="numeric"
                maxLength={4}
                pattern="[0-9]{4}"
                value={accountLast4}
                onChange={(e) => setAccountLast4(e.target.value)}
                placeholder="e.g. 4321"
                className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
              />
            </div>

            <div className="md:col-span-3 flex justify-end">
              <button
                type="submit"
                disabled={savingPayout}
                className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md text-label-lg font-semibold w-full md:w-auto transition-colors ${
                  savingPayout
                    ? "bg-disabled text-on-disabled cursor-not-allowed"
                    : "bg-tertiary text-on-tertiary hover:bg-tertiary-container"
                }`}
              >
                {savingPayout ? "Saving Payout Account..." : "Save Payout Account"}
              </button>
            </div>
          </form>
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
