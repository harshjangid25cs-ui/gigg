import React from "react";

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="bg-surface rounded-lg border border-border p-lg md:p-xl flex flex-col items-center text-center gap-sm">
      {icon ? (
        <div className="w-tap-min h-tap-min rounded-full bg-neutral border border-border text-primary flex items-center justify-center">
          {icon}
        </div>
      ) : null}
      <h2 className="text-h3 font-semibold text-primary">{title}</h2>
      <p className="text-body-sm text-secondary max-w-[var(--prose-max-width)]">{description}</p>
      {action ? <div className="pt-xs">{action}</div> : null}
    </div>
  );
}
