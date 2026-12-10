# Direct UPI QR & UTR Gateway (Ported Behavior Note)

- Source repo: `https://github.com/harshjangid25cs-ui/Tripmate-` (`main` branch, local clone at `C:\dev\tripmate-ref`)
- Inspected: `2026-12-07`
- Target area in Giggs: Admin payment controls (`/admin`), Customer job payment flow (`/jobs/[id]`), Payment RPCs & ledger schema

## 1. Core Feature & Purpose
A zero-fee direct merchant UPI payment system controlled live from Company Admin settings, letting customers pay via a dynamically generated NPCI UPI QR code or UPI app deep link and submit their 12-digit UTR reference number, while `super_admin` audits and verifies or rejects submitted UTRs.

## 2. Admin Controls (Live Settings & Verification)
1. **Merchant & Gateway Configuration**:
   - Singleton config stores:
     - `merchant_upi_vpa` (merchant VPA string, e.g. `merchant@upi`, validated for VPA syntax `local@bank` with no spaces)
     - `merchant_payee_name` (merchant display name shown in UPI apps, validated non-empty)
     - `active_payment_gateway` (`auto | direct_upi_utr | razorpay`)
     - `upi_auto_confirm` (boolean: when true, a valid unique 12-digit UTR immediately unlocks paid state while staying flagged for admin audit; when false, payment remains pending verification until admin approves)
   - Live Admin Preview:
     - Renders an interactive test QR code & deep link preview in the admin panel for the configured `merchant_upi_vpa`, `merchant_payee_name`, and sample/test rupee amount (and Giggs also lets admin adjust UPI surcharge/discount bps and pre-payment per-job `final_price`).
2. **Payment Verification & Rejection Queue**:
   - Dedicated audit stream of `direct_upi_utr` payments displaying customer name/phone, job ID/service, amount, 12-digit `utr_number`, optional `payer_vpa`, and `upi_verification_status` (`pending_verification | verified | rejected`).
   - `super_admin` actions:
     - **Verify**: Marks payment `verified` with actor timestamp and optional audit notes; if awaiting manual approval (`pending`), promotes payment to `paid`, creates warranty hold + worker/society payouts, and transitions job to `paid_initial`.
     - **Reject**: Marks payment `failed` and `upi_verification_status = 'rejected'` with required/optional reason; cancels any un-disbursed `queued` payouts + `held` warranty hold if already auto-confirmed; transitions the job to `payment_failed` so the customer must pay again.

## 3. Customer Checkout Flow (`/jobs/[id]`)
1. When a customer initiates payment (`POST /api/jobs/[id]/pay`) on a payable job (`work_completed` or `payment_failed` retry):
   - Server computes payable amount strictly in integer paise from `COALESCE(final_price, base_price)` plus `upi_adjustment_bps` (`round_half_up`).
   - Returns Razorpay order (when `auto` or `razorpay`) AND/OR Direct UPI QR payload (`merchant_vpa`, `payee_name`, `upi_uri`, `qr_data_url`, payable rupees, adjustment details, `upi_auto_confirm`).
2. Direct UPI URI format follows NPCI standard:
   - `upi://pay?pa=<vpa>&pn=<payee>&am=<rupees_2dp>&cu=INR&tn=<note>&tr=<txn_ref>`
3. UI displays:
   - Merchant UPI ID + Copy UPI ID button + Payee Name
   - Scannable QR image (`qr_data_url` SVG/PNG data URL generated cleanly via `qrcode`)
   - Payable amount breakdown (showing any UPI discount/surcharge if configured)
   - Mobile deep-link CTA (`Open UPI App`)
   - Auto-confirm vs manual-review notice driven by `upi_auto_confirm`
   - Numeric-only 12-digit `utr_number` input (`^\d{12}$`) + optional `payer_vpa` input + Submit button (`POST /api/jobs/[id]/pay-upi`)

## 4. Data Integrity & Security Mapping for Giggs
- **Integer Paise & Split Invariant**: Direct UPI applies `upi_adjustment_bps` on the server to derive `upi_payable_amount`, then runs `compute_payment_split()` so `worker_initial_payout + warranty_hold_amount + platform_gross_fee = total_amount` ALWAYS holds.
- **Unique 12-Digit UTR Anti-Replay**: Partial unique index on `public.payments (utr_number) WHERE utr_number IS NOT NULL AND upi_verification_status IS DISTINCT FROM 'rejected'` prevents reusing one UTR across two payments unless previously rejected.
- **Ownership & State Guards**: Only the owning customer on `work_completed` (or `payment_failed` retry) can submit a UTR via `submit_direct_upi_payment()`, and only `super_admin` can run `admin_verify_upi_payment()` or `admin_set_job_price()`.
- **UI Tokens**: Giggs renders QR container, inputs, badges, and buttons strictly with `DESIGN.md` semantic tokens and polls updates via existing job polling (no Supabase Realtime dependency).
