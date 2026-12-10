import React from "react";
import { PolicyPageLayout, type PolicySection } from "@/components/legal/PolicyPageLayout";

const SECTIONS: PolicySection[] = [
  {
    heading: "1. Marketplace Intermediary Role",
    paragraphs: [
      "Giggs operates a digital dispatch, verification, and payment escrow platform connecting residents and apartment societies in Jaipur with independent KYC-verified plumbers, electricians, and carpenters.",
      "Technicians claim on-demand bookings and scheduled Society Service Drives independently based on verified skill level and service availability.",
    ],
  },
  {
    heading: "2. Arrival OTP & On-Site Execution",
    paragraphs: [
      "Once a technician claims a job, the customer receives a unique 4-digit Arrival OTP. Work may begin only after the technician verifies the customer's Arrival OTP on site.",
      "If work scope exceeds the base service rate, the technician must submit a photo-backed price revision inside Giggs for customer approval before executing extra work. Completion requires a verified after-work photo.",
    ],
  },
  {
    heading: "3. Society Service Drives",
    paragraphs: [
      "Approved Society Admins may schedule building-level drives so verified residents receive coordinated servicing during designated windows.",
      "Residents requesting society membership must await Society Admin approval before joining building drives. Society Admins only see anonymised drive progress and flat completion states, never private chat messages or resident phone numbers.",
    ],
  },
  {
    heading: "4. Platform Conduct & Account Integrity",
    paragraphs: [
      "Users must not attempt to bypass in-app OTP verification, submit fraudulent 12-digit UTR numbers, share misleading revision photos, or circumvent worker KYC checks.",
      "Giggs Operations reserves the right to suspend accounts, forfeit held warranty reserves on verified claims, or pause dispatch access if marketplace rules are violated.",
    ],
  },
];

export default function TermsPage() {
  return (
    <PolicyPageLayout
      eyebrow="Marketplace Terms"
      title="Terms of Service"
      summary="Terms governing home-service bookings, Society Service Drives, Arrival OTP verification, and technician dispatch on Giggs."
      lastUpdated="Dec 2026"
      activeHref="/terms"
      sections={SECTIONS}
    />
  );
}
