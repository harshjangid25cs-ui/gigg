import React from "react";
import { PolicyPageLayout, type PolicySection } from "@/components/legal/PolicyPageLayout";

const SECTIONS: PolicySection[] = [
  {
    heading: "1. WhatsApp OTP Authentication & Phone Privacy",
    paragraphs: [
      "Giggs signs in customers, service technicians, and society admins using a 6-digit one-time passcode delivered via WhatsApp. OTP challenges are stored strictly as keyed cryptographic HMAC-SHA256 digests with a 5-minute expiry and never stored or returned as plaintext.",
      "Phone numbers are masked on account profile views and are never shared between customers and technicians directly. All pre-claim worker offers omit customer names, addresses, flat details, and photos.",
    ],
  },
  {
    heading: "2. Location, Address & Society Data",
    paragraphs: [
      "Service addresses, flat numbers, and map coordinates are collected only to dispatch nearby technicians and confirm on-site visits across Jaipur.",
      "Pre-claim job offers expose only service category, estimated payout, and approximate radius distance. Exact street address and customer name unlock exclusively for the technician who claims the booking.",
    ],
  },
  {
    heading: "3. Job Photos, Evidence & Private Cloud Storage",
    paragraphs: [
      "Before-work photos, extra-parts revision photos, completion photos, warranty claim photos, and message attachments are uploaded to private Cloudflare R2 storage. Files are served exclusively through short-lived presigned URLs after verifying your participation on the job.",
      "Job photo keys and in-job chat channels are scheduled for automated cleanup 90 days after job closure, except where an active dispute, warranty claim, or SOS incident requires retention for resolution.",
    ],
  },
  {
    heading: "4. Payments & Settlement Records",
    paragraphs: [
      "Customer Direct UPI UTR references, payer VPAs, and payment gateway transaction identifiers are stored in protected server tables restricted from counterparty worker queries. Technicians receive settlement amount breakdowns and payout records only.",
    ],
  },
  {
    heading: "5. Data Deletion & Privacy Requests",
    paragraphs: [
      "You can request account deactivation, correction of society membership details, or deletion of personal records once active jobs and 48-hour warranty windows are settled by contacting support@giggs.in or visiting our Support & Contact page.",
    ],
  },
];

export default function PrivacyPage() {
  return (
    <PolicyPageLayout
      eyebrow="Privacy & Data Protection"
      title="Giggs Privacy Policy"
      summary="How Giggs collects, masks, protects, and retains phone authentication, address, photo, and payment records."
      lastUpdated="Dec 2026"
      activeHref="/privacy"
      sections={SECTIONS}
    />
  );
}
