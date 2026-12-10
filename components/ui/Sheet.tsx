"use client";

import React, { useEffect } from "react";

export function Sheet({
  open,
  onClose,
  titleId,
  title,
  icon,
  children,
}: {
  open: boolean;
  onClose: () => void;
  titleId: string;
  title: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-[var(--scrim-backdrop)] p-0 md:p-md"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full md:max-w-[var(--dialog-max-width)] rounded-t-lg md:rounded-lg bg-surface p-lg border border-border flex flex-col gap-md max-h-full overflow-y-auto"
      >
        <div className="flex items-center justify-between gap-sm border-b border-border pb-sm">
          <div className="flex items-center gap-xs min-w-0">
            {icon ? <span className="shrink-0">{icon}</span> : null}
            <h2 id={titleId} className="text-h2 font-semibold text-primary break-words">
              {title}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="inline-flex items-center justify-center min-h-tap-min min-w-tap-min px-sm rounded-md bg-neutral text-primary border border-border text-label-sm font-semibold hover:bg-subtle shrink-0"
          >
            Close
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
