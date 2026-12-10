import React from "react";

export type BadgeVariant =
  | "neutral"
  | "obsidian"
  | "brand"
  | "success"
  | "warning"
  | "danger";

const BADGE_CLASSES: Record<BadgeVariant, string> = {
  neutral: "bg-neutral text-secondary border border-border",
  obsidian: "bg-primary text-on-primary border border-primary",
  brand: "bg-brand-container text-on-brand-container border border-brand",
  success: "bg-success-container text-on-success-container border border-success",
  warning: "bg-warning-container text-on-warning-container border border-warning",
  danger: "bg-danger-container text-on-danger-container border border-danger",
};

export function Badge({
  children,
  variant = "neutral",
  icon,
  className = "",
}: {
  children: React.ReactNode;
  variant?: BadgeVariant;
  icon?: React.ReactNode;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-xs rounded-full px-sm py-xs text-label-sm font-semibold ${BADGE_CLASSES[variant]} ${className}`.trim()}
    >
      {icon ? <span className="shrink-0">{icon}</span> : null}
      <span>{children}</span>
    </span>
  );
}
