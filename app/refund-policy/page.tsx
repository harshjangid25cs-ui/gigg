import React from "react";
import { PolicyPageLayout, type PolicySection } from "@/components/legal/PolicyPageLayout";

const SECTIONS: PolicySection[] = [
  {
    heading: "1. Cancellations & ₹149 On-Site Visit Fee",
    paragraphs: [
      "Customers may cancel an open or pre-arrival booking without penalty prior to the technician verifying the Arrival OTP on site.",
      "If a customer declines a technician's photo-backed price revision after arrival and OTP verification, the booking settles strictly at the ₹149 on-site visit fee.",
    ],
  },
  {
    heading: "2. Direct UPI QR/UTR & Gateway Settlement",
    paragraphs: [
      "After work completion photo upload, customers pay using the server-computed total via Direct UPI QR + 12-digit UTR submission or enabled online gateway checkout.",
      "Direct UPI UTR submissions enter pending verification until verified against bank settlement by Giggs Operations. Rejected or duplicate UTR entries leave the job payable so a valid payment can be submitted.",
    ],
  },
  {
    heading: "3. 48-Hour 8% Warranty Hold & Free Rework",
    paragraphs: [
      "Every settled job holds 8% of the job value in a 48-hour warranty reserve before final technician payout release.",
      "If an issue arises within 48 hours of completion, customers may file a photo-backed warranty claim. Verified claims freeze the 8% hold and dispatch an eligible rework technician at zero additional cost to the customer.",
    ],
  },
  {
    heading: "4. Disputes & Approved Refunds",
    paragraphs: [
      "Either party may open an in-job dispute before job closure with photo evidence. Giggs Operations reviews job logs, photos, and messages to resolve disputes, issue partial or full refunds where warranted, or release held funds.",
      "Approved refunds are initiated back to the original payment source or verified customer UPI account within 5 to 7 working days.",
    ],
  },
];

export default function RefundPolicyPage() {
  return (
    <PolicyPageLayout
      eyebrow="Cancellations, Refunds & Warranty"
      title="Refund & Warranty Policy"
      summary="Clear rules on pre-arrival cancellations, ₹149 visit fees, Direct UPI verification, and Giggs's 48-hour warranty reserve."
      lastUpdated="Dec 2026"
      activeHref="/refund-policy"
      sections={SECTIONS}
    />
  );
}
