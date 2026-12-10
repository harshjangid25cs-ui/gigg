import React from "react";

type CardVariant = "default" | "subtle" | "obsidian" | "brand";

const VARIANT_CLASSES: Record<CardVariant, string> = {
  default: "bg-surface text-primary border border-border",
  subtle: "bg-subtle text-primary border border-border",
  obsidian: "bg-primary text-on-primary border border-primary",
  brand: "bg-brand-container text-on-brand-container border border-brand",
};

export function Card({
  children,
  variant = "default",
  className = "",
  ...props
}: React.HTMLAttributes<HTMLElement> & {
  variant?: CardVariant;
}) {
  return (
    <section
      className={`rounded-lg p-md md:p-lg ${VARIANT_CLASSES[variant]} ${className}`.trim()}
      {...props}
    >
      {children}
    </section>
  );
}

export function SectionHeader({
  eyebrow,
  title,
  description,
  action,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-sm">
      <div className="flex flex-col gap-xs min-w-0">
        {eyebrow ? (
          <p className="text-label-sm font-semibold uppercase tracking-wider text-secondary">
            {eyebrow}
          </p>
        ) : null}
        <h2 className="text-h2 font-semibold text-primary break-words">{title}</h2>
        {description ? (
          <p className="text-body-sm text-secondary break-words">{description}</p>
        ) : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
