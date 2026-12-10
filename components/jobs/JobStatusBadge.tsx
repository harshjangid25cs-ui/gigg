import React from "react";
import {
  AlertIcon,
  CheckIcon,
  DrivesIcon,
  JobsIcon,
  ShieldIcon,
} from "@/components/shell/Icons";
import type { JobStatus } from "@/types/database";

type BadgeVariant = "success" | "verified" | "warning" | "danger" | "neutral" | "brand";

const STATUS_META: Record<
  JobStatus,
  { label: string; variant: BadgeVariant }
> = {
  queued_for_drive: { label: "Queued for drive", variant: "brand" },
  open: { label: "Searching for worker", variant: "warning" },
  auto_assigned: { label: "Assigned", variant: "success" },
  assigned: { label: "Worker assigned", variant: "success" },
  arrived_on_site: { label: "Worker arrived", variant: "success" },
  price_revision_pending: { label: "Quote approval needed", variant: "warning" },
  in_progress: { label: "Work in progress", variant: "success" },
  work_completed: { label: "Work completed", variant: "verified" },
  payment_failed: { label: "Payment failed", variant: "danger" },
  paid_initial: { label: "Paid (48h warranty active)", variant: "verified" },
  warranty_claim_under_review: { label: "Warranty claim review", variant: "warning" },
  rework_in_progress: { label: "Rework in progress", variant: "warning" },
  disputed: { label: "Disputed", variant: "danger" },
  closed: { label: "Closed", variant: "verified" },
  expired: { label: "Expired", variant: "danger" },
  cancelled_by_customer: { label: "Cancelled by customer", variant: "danger" },
  cancelled_by_worker: { label: "Cancelled by worker", variant: "danger" },
  worker_no_show: { label: "Worker no-show", variant: "warning" },
};

function variantClasses(variant: BadgeVariant): string {
  switch (variant) {
    case "success":
      return "bg-success-container text-on-success-container border border-success";
    case "verified":
      return "bg-success text-on-success border border-success";
    case "brand":
      return "bg-brand-container text-on-brand-container border border-brand";
    case "warning":
      return "bg-warning-container text-on-warning-container border border-warning";
    case "danger":
      return "bg-danger-container text-on-danger-container border border-danger";
    case "neutral":
      return "bg-neutral text-secondary border border-border";
  }
}

function renderStatusIcon(variant: BadgeVariant) {
  switch (variant) {
    case "verified":
      return <ShieldIcon aria-hidden="true" />;
    case "success":
      return <CheckIcon aria-hidden="true" />;
    case "brand":
      return <DrivesIcon aria-hidden="true" />;
    case "warning":
      return <JobsIcon aria-hidden="true" />;
    case "danger":
      return <AlertIcon aria-hidden="true" />;
    case "neutral":
      return <JobsIcon aria-hidden="true" />;
  }
}

export function JobStatusBadge({ status }: { status: JobStatus }) {
  const meta = STATUS_META[status];
  return (
    <span
      data-testid="job-status-badge"
      className={`inline-flex items-center gap-xs px-sm py-xs rounded-full text-label-sm font-semibold ${variantClasses(
        meta.variant
      )}`}
    >
      {renderStatusIcon(meta.variant)}
      <span>{meta.label}</span>
    </span>
  );
}
