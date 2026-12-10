import React from "react";
import Link from "next/link";
import { PolicyPageLayout, type PolicySection } from "@/components/legal/PolicyPageLayout";

const SECTIONS: PolicySection[] = [
  {
    heading: "1. Jaipur Support Desk & Operating Hours",
    paragraphs: [
      "Support Hours: Daily, 7:00 AM to 10:00 PM IST (Jaipur Metro service zone).",
      "Email Support: support@giggs.in — please include your 8-character Job Box Code (for example, GIGGS-A1B2) and registered mobile last 4 digits so Operations can trace your booking immediately.",
    ],
  },
  {
    heading: "2. Live Job Safety & SOS Escalation",
    paragraphs: [
      "Every active customer and technician screen includes an SOS / Safety Incident button. Triggering SOS notifies Giggs Operations immediately with the job reference and location context.",
      "For active disputes, Direct UPI payment verification queries, or post-work warranty rework requests, open your booking under Jobs and file a warranty claim or dispute so all evidence photos stay linked to your case.",
    ],
  },
  {
    heading: "3. Society Admin & Technician Onboarding",
    paragraphs: [
      "Residential societies in Jaipur looking to onboard for coordinated Society Service Drives or technicians seeking KYC verification can reach Operations via onboarding@giggs.in.",
    ],
  },
];

export default function ContactPage() {
  return (
    <div className="flex flex-col gap-lg">
      <PolicyPageLayout
        eyebrow="Jaipur Customer & Partner Care"
        title="Support & Contact"
        summary="Reach Giggs Operations in Jaipur for booking assistance, UPI payment verification, warranty claims, and SOS escalations."
        lastUpdated="Dec 2026"
        activeHref="/contact"
        sections={SECTIONS}
      />

      <section className="rounded-lg bg-surface border border-border p-md md:p-lg flex flex-wrap items-center justify-between gap-md">
        <div className="flex flex-col gap-xs">
          <h2 className="text-h3 font-semibold text-primary">
            Need help with an active booking?
          </h2>
          <p className="text-body-sm text-secondary">
            Track live dispatch, messages, or file a warranty claim from your jobs dashboard.
          </p>
        </div>
        <div className="flex flex-wrap gap-sm">
          <Link
            href="/jobs"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container transition-colors"
          >
            Go to My Jobs
          </Link>
          <Link
            href="/login"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors"
          >
            WhatsApp Sign In
          </Link>
        </div>
      </section>
    </div>
  );
}
