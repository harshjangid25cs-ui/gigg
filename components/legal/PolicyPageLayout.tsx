import React from "react";
import Link from "next/link";
import { ArrowRightIcon, ShieldIcon } from "@/components/shell/Icons";

export type PolicySection = {
  heading: string;
  paragraphs: string[];
};

const POLICY_NAV_LINKS = [
  { href: "/privacy", label: "Privacy Policy" },
  { href: "/terms", label: "Terms of Service" },
  { href: "/refund-policy", label: "Refund & Warranty Policy" },
  { href: "/contact", label: "Support & Contact" },
] as const;

export function PolicyPageLayout({
  eyebrow,
  title,
  summary,
  lastUpdated,
  activeHref,
  sections,
}: {
  eyebrow: string;
  title: string;
  summary: string;
  lastUpdated: string;
  activeHref: string;
  sections: PolicySection[];
}) {
  return (
    <div className="flex flex-col gap-lg">
      <header className="rounded-lg bg-surface border border-border p-md md:p-lg flex flex-col gap-sm">
        <div className="flex flex-wrap items-center justify-between gap-sm">
          <span className="inline-flex items-center gap-xs rounded-full bg-brand-container text-on-brand-container px-sm py-xs text-label-sm font-semibold">
            <ShieldIcon aria-hidden="true" />
            <span>{eyebrow}</span>
          </span>
          <span className="text-label-sm font-semibold text-secondary tabular-nums">
            Effective {lastUpdated}
          </span>
        </div>
        <h1 className="text-h1 md:text-h1-lg font-bold text-primary mt-xs">
          {title}
        </h1>
        <p className="text-body-md text-secondary max-w-[var(--prose-max-width)]">
          {summary}
        </p>
      </header>

      <div className="flex flex-col gap-md">
        {sections.map((section) => (
          <section
            key={section.heading}
            className="rounded-lg bg-surface border border-border p-md md:p-lg flex flex-col gap-sm"
          >
            <h2 className="text-h2 font-semibold text-primary">
              {section.heading}
            </h2>
            {section.paragraphs.map((text, idx) => (
              <p key={idx} className="text-body-md text-secondary">
                {text}
              </p>
            ))}
          </section>
        ))}
      </div>

      <nav
        aria-label="Policy and support pages"
        className="rounded-lg bg-surface border border-border p-md flex flex-col gap-sm"
      >
        <div className="flex flex-wrap items-center gap-sm">
          {POLICY_NAV_LINKS.map((link) => {
            const isCurrent = link.href === activeHref;
            return (
              <Link
                key={link.href}
                href={link.href}
                aria-current={isCurrent ? "page" : undefined}
                className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md border text-label-sm font-semibold transition-colors ${
                  isCurrent
                    ? "bg-primary text-on-primary border-primary"
                    : "bg-surface text-primary border-border hover:bg-subtle"
                }`}
              >
                {link.label}
              </Link>
            );
          })}
          <Link
            href="/"
            className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md py-sm rounded-md bg-subtle text-primary border border-border text-label-sm font-semibold hover:bg-neutral transition-colors"
          >
            <span>Return Home</span>
            <ArrowRightIcon aria-hidden="true" />
          </Link>
        </div>
      </nav>
    </div>
  );
}
