# Plan: UI Redesign — Urban Utility Port from Stitch Exports

- **Task ID:** `ui-stitch-port`
- **Status:** Draft — awaiting explicit approval (`APPROVED UI REDESIGN PLAN`) and answers to Q1–Q5 before editing any tokens, components, routes, or tests.
- **Sources Read:**
  - Repo: `AGENTS.md`, `DESIGN.md`, `app/tokens.css`, `app/globals.css`, `app/layout.tsx`, `app/styleguide/page.tsx`, `scripts/guard-hardcoded.mjs`, `scripts/generate-tokens.mjs`, `components/shell/AppShell.tsx`, `components/shell/Icons.tsx`, `.agents/rules/{00-no-guessing,frontend,security}.md`, `app/{page,jobs/page,drives/page,messages/page,worker/jobs/[id]/page}.tsx`, `tests/unit/{tokens,guard-hardcoded}.test.ts`, and all E2E specs (`shell, booking, worker, revisions, drives, ratings-messages, ops, auth`).
  - Visual System (Authoritative): `C:\dev\stitch-giggs-ref\design.md`, `C:\dev\stitch-giggs-ref\urban_utility\DESIGN.md`, and exported screens (`screen.png` + `code.html`).
  - Layout Fallback Only (Missing Mobile/Sheet Screens): `C:\dev\stitch-giggs-portal-ref` (`landing_page_mobile`, `login_mobile`, `role_onboarding_mobile`, `profile_mobile`, `sheet_b_file_warranty_claim_mobile`; Navy/Marigold/`Hind` styling strictly ignored; `sheet_a_direct_upi_checkout_mobile` deferred to T19).

---

## 1. Exact Stitch-to-Giggs Mapping & Unbuilt Feature Deferrals

### A. Authoritative Reference (`C:\dev\stitch-giggs-ref`)

| Stitch Export Folder | Visual Role | Target Giggs Route / Component | Notes & Deferred (Unbuilt Backend) Elements |
|---|---|---|---|
| `design.md`, `urban_utility/DESIGN.md` | Urban Utility tokens & flat rules | `DESIGN.md`, `app/tokens.css`, `app/globals.css`, `components/shell/AppShell.tsx`, `components/ui/*` | Updates tokens cleanly in lockstep with `npm run design:tokens`. |
| `customer_home_book_service_1`, `_2`, `customer_home_mobile_1`, `_2` | Desktop + mobile customer booking | `app/jobs/new/page.tsx`, `components/jobs/BookJobForm.tsx` | **Deferred:** Static "Tomorrow 10–11 AM" slot picker, promo/cart bar, "Call Society Desk" (`O-11`). Keep live rate-card service cards, ₹ visit fee notice, address/coordinates, 48h 8% warranty hold summary card, and Society Drives spotlight link to `/drives`. |
| `customer_live_job_tracker_otp_1`, `_2`, `live_job_tracker_otp_mobile_1`, `_2` | 5-step tracker, 4-box Arrival OTP, revision diff card, post-completion rating | `app/jobs/[id]/page.tsx`, `components/jobs/JobTracker.tsx`, `components/jobs/JobSafetyControls.tsx` | **Deferred:** Interactive Map / Gate Pass (`O-04`), "Call via Proxy" (`O-11`), fake Loyalty discount banner. Keep real 4-digit OTP 4-box display (customer-only), R2 revision photo preview + approve/reject sheet, 1–5 star rating, and Claims/Disputes/SOS sheets. |
| `worker_dashboard_job_execution`, `worker_dashboard_mobile`, `worker_home_direct_offers_mobile_1`, `_2`, `worker_active_job_execution_mobile_1`, `_2` | Worker status/KPI bar, redacted offer cards with countdown, shift execution | `app/worker/page.tsx`, `app/worker/jobs/[id]/page.tsx`, `components/worker/WorkerDashboard.tsx`, `components/worker/WorkerJobExecution.tsx` | **Strictly Preserved:** Offer cards remain 100% redacted (service, approx km, ₹ price, countdown — NO customer name/flat/address/phone). Active execution keeps 4-box OTP input, R2 revision proposal, mandatory R2 after-photo completion, Job Messages, and SOS button. **Deferred:** Instant balance withdraw button. |
| `worker_earnings_48h_warranty_holds_mobile_1`, `_2` | Worker payouts & 48h hold explanation | `components/profile/ProfileView.tsx` & `components/worker/WorkerDashboard.tsx` | **Live Data Only:** Render worker's real KYC badge, rating, safe payout account (`maskedDestination`), and settled `payouts` total (`app/profile/page.tsx`). **Deferred:** 30-day transaction filter / CSV tax slip / instant withdraw action (no endpoints in `API_CONTRACTS.md`). |
| `society_service_drives`, `society_service_drives_mobile`, `society_drives_resident_approvals`, `create_service_drive_modal_commission_ledger_1`, `_2` | Customer Drives, Admin Approvals & Create Drive modal, Worker Batch Drives | `app/drives/page.tsx`, `components/drives/CustomerDrivesView.tsx`, `components/drives/AdminDrivesView.tsx`, `components/drives/WorkerDrivesView.tsx` | **Deferred:** Tiered bulk discount simulator, "Download Gate Pass QR", RWA payout CSV/UTR ledger (`API_CONTRACTS.md` has no commission-payouts read endpoint for `society_admin` yet). **Live Preserved:** Strict redaction on `WorkerDrivesView`; Admin shows only real resident name + flat (`never` phones/chats). |
| `in_job_messaging`, `in_job_messaging_mobile` | Desktop split inbox + thread, mobile focused thread | `app/messages/page.tsx`, `components/messages/MessagesWorkspace.tsx`, `components/messages/JobMessageThread.tsx` | Uses flat obsidian outgoing bubbles (`bg-primary text-on-primary`), crisp bordered incoming bubbles (`bg-surface border-border`), R2 presigned attachment upload/preview, and read-only closed banner. Zero real OTP leakage to workers (`Arrival OTP Ready` pill omitted or customer-only). |
| `ops_console`, `super_admin_ops_workstation_1`, `_2`, `disputes_sos_incidents_triage_1`, `_2` | Master-detail Ops Workstation + sticky SOS banner + KPI strip + D-09 rework math | `app/ops/page.tsx`, `components/ops/OpsConsole.tsx`, `components/ops/WhatsAppLinkerPanel.tsx` | Keep **all 4 real tabs** (Claims, Disputes, Incidents / SOS, WhatsApp OTP Linker). **Deferred:** `worker_kyc_payouts_monitor_1`/`_2` and Audit Log sidebar (Digilocker/Police KYC review & ops payout-retry endpoints are not in T00–T18 `API_CONTRACTS.md`; omit fake queues rather than inventing endpoints). Keep real `rework_cost`, `warranty_hold`, and D-09 `platform_topup` calculator preview cleanly. |

### B. Layout Fallback Reference (`C:\dev\stitch-giggs-portal-ref` — Urban Utility Tokens Only)

| Fallback Screen (`code.html`) | Target Giggs Route / Component | Layout Pattern Adopted (All Navy/Marigold/`Hind` Stripped) |
|---|---|---|
| `landing_page_mobile` | `app/page.tsx` | Jaipur hero banner, search bar linking cleanly to `/jobs/new` & `/drives`, 3×2 service/category quick-entry grid (no static fake prices or dead routes), solid obsidian `#09090B` Society Service Drives spotlight card, 3-card Trust Guarantee strip (Arrival OTP, Photo-Backed Revisions, 48h 8% Warranty Hold), and role entry links (`/jobs/new`, `/worker`, `/drives`, `/ops`, `/login`). |
| `login_mobile` | `app/login/page.tsx`, `components/auth/WhatsAppLoginForm.tsx` | Centered single-column flat card (`#FFFFFF`, `border-border`) with `+91` phone input and 6-digit OTP verification flow. (**Deferred:** "Continue with Google" OAuth button — `D-10` supports WhatsApp OTP only; do not add a dead OAuth button.) |
| `role_onboarding_mobile` | `app/onboarding/page.tsx`, `components/auth/OnboardingForm.tsx` | Centered form card (`Full name`) + 2 crisp selectable Customer/Worker radio cards with active `2px` obsidian border (`#09090B`). (**Deferred:** Verified phone badge / locality select that backend does not accept — keep exact `POST /api/auth/onboarding` `{ full_name, role }` fields.) |
| `profile_mobile` | `app/profile/page.tsx`, `components/profile/ProfileView.tsx` | Initials avatar circle (`bg-primary text-on-primary`), role pill (`bg-brand-container text-brand` for Drives/role, `bg-success-container` for KYC verified), masked phone (`+91 ••••• ••210`), clean role summary cards, and outline danger Sign Out button (`border-danger text-danger`). |
| `sheet_b_file_warranty_claim_mobile` | `components/jobs/JobSafetyControls.tsx` | Flat bottom sheet (mobile) / centered dialog (desktop) over `#09090B` 40% scrim (no blur), clean dashed R2 photo upload dropzone, and primary full-width submit CTA. |
| `sheet_a_direct_upi_checkout_mobile` | **Deferred to T19** | Do **not** implement fake Direct UPI QR / UTR checkout UI in this port (backend belongs to upcoming T19). Existing Razorpay/Pay flow stays unchanged. |

---

## 2. Token Synchronization (`DESIGN.md` -> `app/tokens.css`) & Test Impact

### Proposed `DESIGN.md` Update (Strict Urban Utility Palette, AA Contrast Verified)
Notice how keeping Giggs's existing semantic token keys (`primary`, `secondary`, `tertiary`, `neutral`, `surface`, `border`, etc.) preserves compatibility while adding 4 Urban Utility tokens (`subtle`, `border-strong`, `brand`, `brand-container`, `on-brand-container`, `warning`):

| Token Key | Current Value | New Urban Utility Value | Usage & Contrast |
|---|---|---|---|
| `primary` | `#0F172A` | `#09090B` | Obsidian headings, primary text |
| `on-primary` | `#FFFFFF` | `#FFFFFF` | Text on `#09090B` |
| `secondary` | `#475569` | `#52525B` | Secondary copy, inactive nav (>= 7.3:1 on `#FFFFFF`/`#F4F4F5`) |
| `tertiary` | `#C2410C` | `#09090B` | Primary CTA fill `#09090B`, active focus ring |
| `tertiary-container` | `#9A3412` | `#27272A` | Primary CTA hover fill |
| `on-tertiary` | `#FFFFFF` | `#FFFFFF` | Primary CTA label |
| `neutral` | `#F8FAFC` | `#F4F4F5` | Canvas backdrop (Zinc 100) |
| `surface` | `#FFFFFF` | `#FFFFFF` | Cards, inputs, top bar, nav rail/sidebar, bottom bar |
| `subtle` *(new)* | — | `#FAFAFA` | Category tiles, inner list rows, table headers |
| `border` | `#CBD5E1` | `#E4E4E7` | 1px hairline border (`border-border`) |
| `border-strong` *(new)* | — | `#D4D4D8` | Secondary outline button border / hover (`border-border-strong`) |
| `brand` *(new)* | — | `#4F46E5` | Society Drives accent & active trust highlights (5.37:1 on `#EEF2FF`) |
| `brand-container` *(new)* | — | `#EEF2FF` | Society Drives soft solid badge/banner fill |
| `on-brand-container` *(new)* | — | `#312E81` | High-contrast dark indigo ink on `brand-container` (>= 10:1) |
| `warning` *(new)* | — | `#B45309` | Warning icon/border/text accent |
| `warning-container` | `#FEF3C7` | `#FEF3C7` | Unchanged |
| `on-warning-container` | `#78350F` | `#78350F` | Unchanged |
| `success` / `-container` | `#15803D` / `#DCFCE7` | Unchanged | Unchanged |
| `danger` / `-container` | `#B91C1C` / `#FEE2E2` | Unchanged | Unchanged |
| `disabled` / `on-disabled` | `#E2E8F0` / `#475569` | `#E4E4E7` / `#52525B` | Disabled buttons/tabs (passes WCAG AA 5.9:1) |
| `rounded` (`sm, md, lg, full`) | `6px, 12px, 16px, 9999px` | `6px, 10px, 14px, 9999px` | Matches Stitch Urban Utility geometry (or keep `12px`/`16px` pending Q2) |

### Files Impacted by Token Update (`Phase 1` Lockstep)
- `DESIGN.md` -> regenerate `app/tokens.css` via `npm run design:tokens` -> update `app/globals.css` semantic utility vars (`--workspace-max-width`, `--otp-box-size`, `--nav-rail-width`, etc., using `calc(var(--spacing-...))` so `guard-hardcoded.mjs` stays 100% green).
- `app/styleguide/page.tsx`: keep all `data-testid` hooks (`token-h1`, `token-h1-lg`, `token-body-md`, `token-label-lg`, `token-label-sm`, `token-money`, `primary-button-default`) plus add swatches for `subtle`, `border-strong`, `brand`, `brand-container`, and `warning`.
- `tests/unit/tokens.test.ts`: update expected hex literals (`#09090b` for `--color-primary` & `--color-tertiary`).
- `tests/e2e/shell.spec.ts`: update computed `primary-button-default` background assertion from `rgb(194, 65, 12)` (`#c2410c`) to `rgb(9, 9, 11)` (`#09090b`).

---

## 3. Four-Phase Implementation Plan

### Phase 1 — Design Tokens, Reusable UI Primitives, `AppShell`, & Landing Page (`/`)
- **Files:**
  - `DESIGN.md`, `app/tokens.css` (generated), `app/globals.css`
  - `components/ui/` (lightweight flat primitives strictly using tokens: `UiCard`, `StatusPill`, `KpiCard`, `ModalSheet`, `EmptyStateCard`, `TabularPrice` — avoiding any CSS shadows/blur)
  - `components/shell/AppShell.tsx` & `components/shell/Icons.tsx`:
    - Mobile `< 768px`: flat `56px` white sticky top bar (`bg-surface border-b-[1px] border-border`), `64px` fixed bottom nav (`Jobs`, `Drives`, `Messages`, `Profile` / or 5-item `NAV_ITEMS` pending Q1), generous bottom clearance so CTAs never clip.
    - Tablet `768px–1023px`: `76px` fixed white left icon rail (`bg-surface border-r-[1px] border-border`).
    - Desktop `>= 1024px`: `240px` fixed white left sidebar (`bg-surface border-r-[1px] border-border`), workspace container capped cleanly at `1120px` (or `1440px` on `/ops`).
    - **Note:** Only show navigation links to live routes (`/`, `/jobs`, `/drives`, `/messages`, `/profile`, plus quick links when appropriate).
  - `app/page.tsx` & `app/styleguide/page.tsx`
  - `tests/unit/tokens.test.ts`, `tests/e2e/shell.spec.ts`
- **Verify Phase 1:** `npm run check`, `npm run db:test`, `npm run e2e` (twice).

### Phase 2 — Customer Portal (`/jobs`, `/jobs/new`, `/jobs/[id]`) & In-Job Messaging (`/messages`)
- **Files:**
  - `components/jobs/BookJobForm.tsx`, `app/jobs/new/page.tsx`: 2-column desktop split (`8-col` service package selection + address/coordinates inputs left, `4-col` sticky Booking Summary + 48h 8% hold protection card right); single-column mobile with crisp bottom CTA clearance. Preserve exact labels (`"Service address"`, `"Latitude"`, `"Longitude"`, `"Confirm & Find Worker"`), radio role on service cards, and `₹` `tabular-nums`.
  - `components/jobs/JobsList.tsx`, `app/jobs/page.tsx`, `components/jobs/JobStatusBadge.tsx`
  - `components/jobs/JobTracker.tsx`, `components/jobs/JobSafetyControls.tsx`, `app/jobs/[id]/page.tsx`: 5-step job stepper, 4-box tabular Arrival OTP card (`data-testid="customer-arrival-otp"` preserving `/^\d{4}$/` text for customer), Revision comparison card (`data-testid="customer-price-revision-card"`) with signed R2 preview + Approve/Reject sheet, 1–5 Rating card (`data-testid="customer-rating-card"` & `"customer-rating-summary"`), and flat bottom-sheet / modal forms for Cancel, File Warranty Claim, Open Dispute, and SOS (`data-testid="job-sos-button"`).
  - `components/messages/MessagesWorkspace.tsx`, `components/messages/JobMessageThread.tsx`, `app/messages/page.tsx`: desktop/tablet split inbox + thread, mobile inbox/thread toggle, flat obsidian outgoing vs white bordered incoming bubbles, R2 attachment preview, closed-channel banner.
- **Verify Phase 2:** `npm run check`, `npm run db:test`, `npm run e2e` (twice).

### Phase 3 — Worker Portal (`/worker`, `/worker/jobs/[id]`) & Society Drives Portal (`/drives`)
- **Files:**
  - `components/worker/WorkerDashboard.tsx`, `app/worker/page.tsx`: flat Online/Offline toggle card + KYC Verified pill + tabular stats, strictly redacted Direct Offer cards (service, approx km, `₹` offered price, live countdown timer, single Claim button — zero PII before claim), active job list.
  - `components/worker/WorkerJobExecution.tsx`, `app/worker/jobs/[id]/page.tsx`: Arrival OTP 4-box visual wrapper synced cleanly with `<input aria-label="4-digit arrival OTP">` (`worker.spec.ts:382` compatibility!), Price Revision card + R2 photo upload, mandatory Completion Photo card + `"Complete Job"` CTA, In-Job Messages shortcut & SOS button.
  - `components/drives/CustomerDrivesView.tsx`, `components/drives/AdminDrivesView.tsx`, `components/drives/WorkerDrivesView.tsx`, `app/drives/page.tsx`:
    - Customer: membership status card, Society Collecting Drives list with clear tier/status pills and flat `Book onto Drive` CTA.
    - Society Admin: flat 3-card KPI strip (`Pending Requests`, `Active Drives`, `Queued Flats`), Resident Approvals queue (`Approve` / `Reject` buttons preserving exact accessible names), Create Service Drive modal/panel (`Create Drive` / `Open Drive for Workers`), zero resident phone exposure.
    - Worker: strictly redacted open Society Drives cards (`skill`, distance, flat count, batch value, `Claim Whole Drive`).
- **Verify Phase 3:** `npm run check`, `npm run db:test`, `npm run e2e` (twice).

### Phase 4 — Super Admin Ops Workstation (`/ops`) & Auth/Profile (`/login`, `/onboarding`, `/profile`)
- **Files:**
  - `components/ops/OpsConsole.tsx`, `components/ops/WhatsAppLinkerPanel.tsx`, `app/ops/page.tsx`:
    - Sticky red `#FEE2E2`/`#B91C1C` active SOS alert banner whenever unresolved incidents exist, flat 4-KPI summary bar (`Open Claims`, `Open Disputes`, `Active SOS / Incidents`, `Resolved`), master-detail split (`xl` table/queue left + sticky detail/action panel right; stacked cards `< md`), side-by-side R2 evidence photo previews, live D-09 Rework settlement calculator (`Hold`, `Rework Cost`, `Platform Top-up`, `Platform Retained`), and crisp WhatsApp OTP Linker tab (`WhatsAppLinkerPanel`).
    - Preserve exact `<table>`, tab labels (`Warranty Claims (N)`, `Disputes (N)`, `Incidents / SOS (N)`, `WhatsApp OTP Linker`), and button labels asserted in `tests/e2e/ops.spec.ts` and `tests/e2e/auth.spec.ts`.
  - `components/auth/WhatsAppLoginForm.tsx`, `app/login/page.tsx`, `components/auth/OnboardingForm.tsx`, `app/onboarding/page.tsx`: Urban Utility flat card polish matching `login_mobile` & `role_onboarding_mobile` structures without Google OAuth or unbacked locality inputs.
  - `components/profile/ProfileView.tsx`, `app/profile/page.tsx`: initials avatar, role/KYC/society cards, masked phone (`+91 ••••• ••210`), settled earnings card (`text-money` tabular `₹`), and Sign Out button.
  - Final polish pass: remove `drives`/`messages` from `booking.spec.ts` `UNBUILT_SHELL_PREFETCHES` if all `NAV_ITEMS` are built and verified, inspect screenshots/overflow across `320, 360, 390, 768, 1024, 1440`, and run full axe WCAG 2.2 AA validation.
- **Verify Phase 4 (Final):** `npm run check`, `npm run db:test`, `npm run e2e` (twice consecutively), capture `git status` & paste real outputs.

---

## 4. Verification Checklist (Enforced After Every Phase)
- `npm run check` (`design:lint` 0 errors, token drift 0 diffs, `guard-hardcoded.mjs` clean, `tsc --noEmit`, `eslint .`, `vitest run`)
- `npm run db:test` (all 19 SQL test files + all 17 live Postgres integration suites pass — zero backend regressions)
- `npm run e2e` **run twice back-to-back** (all Playwright tests including `auth.spec.ts`, `booking.spec.ts`, `worker.spec.ts`, `revisions.spec.ts`, `drives.spec.ts`, `ratings-messages.spec.ts`, `ops.spec.ts`, `shell.spec.ts`)
- Every interactive control >= `44px` (`48px` primary CTAs), zero horizontal scroll down to `320px`, zero serious/critical WCAG 2.2 AA violations via `@axe-core/playwright` at `360px` and `1280px`.

---

## 5. Questions Requiring Approval Before Phase 1 Begins

1. **Q1 — Bottom/Side Nav Items (`Home` vs 4-Tab Bar):** `lib/config.ts` (`NAV_ITEMS`) currently defines **5** shell items (`Home`, `Jobs`, `Drives`, `Messages`, `Profile`) checked by `AppShell.tsx` and `shell.spec.ts`. Stitch's Urban Utility mobile footer shows **4** items (`Jobs`, `Drives`, `Messages`, `Profile`, moving Home to the top-left `Giggs` logo link). Should we **keep the 5-item `NAV_ITEMS`** (`Home`, `Jobs`, `Drives`, `Messages`, `Profile`) for full `AppShell`/`NAV_ITEMS` compatibility OR update `NAV_ITEMS` to 4 items (putting `Home` on the top bar `Giggs` wordmark)? *(Keeping 5 items avoids changing `lib/config.ts` `NavConfig` tuple length; switching to 4 items matches Stitch's mobile bar strictly.)*
2. **Q2 — Border Radius Scale (`10px`/`14px` vs `12px`/`16px`):** Approve updating `DESIGN.md` `rounded.md` from `12px` -> `10px` and `rounded.lg` from `16px` -> `14px` (per Stitch `urban_utility/DESIGN.md`) OR keep `12px`/`16px`?
3. **Q3 — Top Bar Background on Mobile/Desktop (`#FFFFFF` vs `#09090B`):** Current `AppShell.tsx` uses a dark top bar (`bg-primary text-on-primary`), whereas Stitch Urban Utility uses a crisp `#FFFFFF` flat top bar (`bg-surface text-primary border-b-[1px] border-border`) across all breakpoints. Confirm switching the top bar to `#FFFFFF` with `1px solid #E4E4E7` bottom hairline border?
4. **Q4 — Deferred Unbacked Stitch Widgets:** Confirm omitting **all** Stitch widgets whose backends do not exist in T00–T18 (`Maps/Gate Pass O-04`, `Call via Proxy O-11`, `Direct UPI QR T19`, `Google OAuth login`, `Static slot/promo checkout picker`, `Instant Balance Withdraw`, `RWA Payout CSV/UTR Ledger`, and `Ops Worker KYC/Payouts Monitor`) rather than rendering disabled placeholder controls?
5. **Q5 — Lockstep Test Updates in Phase 1:** Confirm updating `tests/unit/tokens.test.ts`, `tests/e2e/shell.spec.ts` (`rgb(194, 65, 12)` -> `rgb(9, 9, 11)` on `primary-button-default`), and `app/styleguide/page.tsx` in Phase 1 right after regenerating `app/tokens.css` from the updated `DESIGN.md`?
