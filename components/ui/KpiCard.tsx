import React from "react";

export function KpiCard({
  label,
  value,
  hint,
  accent = "default",
}: {
  label: string;
  value: string;
  hint?: string;
  accent?: "default" | "brand" | "success" | "warning";
}) {
  const accentBorder =
    accent === "brand"
      ? "border-brand bg-brand-container text-on-brand-container"
      : accent === "success"
        ? "border-success bg-success-container text-on-success-container"
        : accent === "warning"
          ? "border-warning bg-warning-container text-on-warning-container"
          : "border-border bg-surface text-primary";

  const labelTone = accent === "default" ? "text-secondary" : "text-current";

  return (
    <div className={`rounded-lg border p-md flex flex-col gap-xs ${accentBorder}`}>
      <p className={`text-label-sm font-semibold uppercase tracking-wider ${labelTone}`}>
        {label}
      </p>
      <p className="text-money font-bold tabular-nums break-words">{value}</p>
      {hint ? <p className={`text-body-sm ${labelTone}`}>{hint}</p> : null}
    </div>
  );
}
