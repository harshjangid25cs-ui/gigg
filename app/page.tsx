import Link from "next/link";
import {
  ArrowRightIcon,
  CheckIcon,
  ClockIcon,
  DrivesIcon,
  JobsIcon,
  KeyIcon,
  MapPinIcon,
  SearchIcon,
  ShieldIcon,
  WrenchIcon,
} from "@/components/shell/Icons";
import { Badge } from "@/components/ui/Badge";
import { Card } from "@/components/ui/Card";
import { DISPATCH_CONFIG, MONEY_CONFIG } from "@/lib/config";
import { getPublicPlatformSettings } from "@/lib/platform-settings";
import { getServerComponentActor } from "@/lib/server-auth";
import type { AppRole } from "@/types/database";

export const dynamic = "force-dynamic";

const SERVICE_TILES = [
  {
    code: "AC",
    title: "AC & Cooling",
    scope: "Servicing, gas & cooling",
    href: "/jobs/new?q=AC",
  },
  {
    code: "EL",
    title: "Electrician",
    scope: "MCB, fans & wiring",
    href: "/jobs/new?q=Electrician",
  },
  {
    code: "PL",
    title: "Plumber",
    scope: "Taps, mixers & leaks",
    href: "/jobs/new?q=Plumber",
  },
  {
    code: "AP",
    title: "Appliance Repair",
    scope: "Geyser, RO & washer",
    href: "/jobs/new?q=Appliance",
  },
  {
    code: "CP",
    title: "Carpentry",
    scope: "Doors, locks & hinges",
    href: "/jobs/new?q=Carpentry",
  },
  {
    code: "DC",
    title: "Deep Cleaning",
    scope: "Kitchen & bath scrub",
    href: "/jobs/new?q=Cleaning",
  },
] as const;

const HOW_IT_WORKS_STEPS = [
  {
    step: "01",
    title: "Book on upfront rate card",
    body: "Pick your service and share your flat or street address. Nearby KYC-verified workers see distance and offered rate only until claimed.",
  },
  {
    step: "02",
    title: "Verify doorstep Arrival OTP",
    body: "Share your 4-digit OTP only when the technician arrives. Extra scope requires a worker photo and your explicit in-app approval.",
  },
  {
    step: "03",
    title: "Pay safely with warranty hold",
    body: `Settle after completion photos are uploaded. ${MONEY_CONFIG.warrantyHoldBps / 100}% stays reserved for ${MONEY_CONFIG.warrantyHours} hours for verified rework claims.`,
  },
] as const;

const GUARANTEES = [
  {
    title: "Arrival OTP Verification",
    body: "Jobs start only when you share your 4-digit OTP at the doorstep.",
    icon: KeyIcon,
  },
  {
    title: "Photo-Backed Revisions",
    body: "Scope changes require worker photos and your explicit approval before work continues.",
    icon: JobsIcon,
  },
  {
    title: `${MONEY_CONFIG.warrantyHours}-Hour ${MONEY_CONFIG.warrantyHoldBps / 100}% Warranty Hold`,
    body: `A warranty reserve stays protected for ${MONEY_CONFIG.warrantyHours} hours after completion for verified claims.`,
    icon: ShieldIcon,
  },
] as const;

function roleWorkspaceShortcut(role: AppRole): {
  title: string;
  description: string;
  href: string;
  cta: string;
} {
  switch (role) {
    case "worker":
      return {
        title: "Worker dispatch ready",
        description: "Go online to receive nearby job waves, verify arrival OTPs, and track payouts.",
        href: "/worker",
        cta: "Open Worker Dashboard",
      };
    case "society_admin":
      return {
        title: "Society Drives portal",
        description: "Approve verified flat residents and coordinate apartment maintenance drives.",
        href: "/drives",
        cta: "Manage Society Drives",
      };
    case "super_admin":
      return {
        title: "Operations & Company Admin",
        description: "Verify Direct UPI payments, review warranty claims/SOS, and manage Jaipur settings.",
        href: "/admin",
        cta: "Open Company Admin",
      };
    case "customer":
      return {
        title: "Welcome back",
        description: "Track your active service bookings, arrival OTPs, or schedule another visit.",
        href: "/jobs",
        cta: "View Your Jobs",
      };
  }
}

export default async function HomePage() {
  const [settings, actor] = await Promise.all([
    getPublicPlatformSettings(),
    getServerComponentActor(),
  ]);

  const activeShortcut = actor ? roleWorkspaceShortcut(actor.role) : null;

  return (
    <div className="flex flex-col gap-lg">
      {/* Split Consumer Hero + Service Picker */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-lg items-stretch">
        <Card className="lg:col-span-7 flex flex-col justify-between gap-lg">
          <div className="flex flex-col gap-md">
            <div className="flex flex-wrap items-center gap-sm">
              <Badge variant="neutral" icon={<MapPinIcon aria-hidden="true" />}>
                {settings.city_name} Marketplace
              </Badge>
              <Badge variant="brand" icon={<DrivesIcon aria-hidden="true" />}>
                {settings.hero_badge_text}
              </Badge>
            </div>

            <div className="flex flex-col gap-xs max-w-[var(--prose-max-width)]">
              <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
                {settings.hero_title}
              </h1>
              <p className="text-body-md text-secondary">
                {settings.hero_subtitle}
              </p>
            </div>

            <form
              action="/jobs/new"
              method="get"
              className="flex flex-col sm:flex-row gap-sm items-stretch sm:items-center pt-xs"
            >
              <label htmlFor="home-service-search" className="sr-only">
                Search home repair services
              </label>
              <div className="flex-1 min-w-0 flex items-center gap-sm px-md rounded-md bg-subtle border border-border focus-within:bg-surface focus-within:border-tertiary">
                <span aria-hidden="true" className="text-secondary shrink-0">
                  <SearchIcon />
                </span>
                <input
                  id="home-service-search"
                  name="q"
                  type="search"
                  placeholder="Search AC, electrician, plumber, lock fitting..."
                  className="w-full min-h-tap-min bg-transparent text-body-md text-primary placeholder:text-secondary focus:outline-none"
                />
              </div>
              <button
                type="submit"
                className="inline-flex items-center justify-center gap-xs min-h-tap-min px-lg rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container transition-colors shrink-0 w-full sm:w-auto"
              >
                <span>Find Service</span>
                <ArrowRightIcon aria-hidden="true" />
              </button>
            </form>

            {/* Quick Category Pills */}
            <div className="flex flex-wrap items-center gap-xs pt-xs">
              <span className="text-label-sm font-semibold text-secondary mr-xs">
                Popular:
              </span>
              {SERVICE_TILES.slice(0, 4).map((tile) => (
                <Link
                  key={tile.title}
                  href={tile.href}
                  className="inline-flex items-center min-h-tap-min px-sm rounded-full bg-subtle border border-border hover:border-border-strong hover:bg-neutral text-label-sm font-semibold text-primary transition-colors"
                >
                  {tile.title}
                </Link>
              ))}
            </div>
          </div>

          <div className="pt-md border-t border-border flex flex-wrap items-center justify-between gap-sm">
            <div className="flex flex-wrap items-center gap-md text-label-sm text-secondary">
              <span className="inline-flex items-center gap-xs font-semibold text-primary">
                <CheckIcon aria-hidden="true" />
                <span>KYC-verified pros</span>
              </span>
              <span className="inline-flex items-center gap-xs font-semibold text-primary">
                <KeyIcon aria-hidden="true" />
                <span>4-digit arrival OTP</span>
              </span>
              <span className="inline-flex items-center gap-xs font-semibold text-primary">
                <ClockIcon aria-hidden="true" />
                <span>{DISPATCH_CONFIG.wave1.ttlSeconds}s dispatch waves</span>
              </span>
            </div>

            {!actor ? (
              <Link
                href="/login"
                className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-subtle transition-colors"
              >
                <span>Sign in with WhatsApp OTP</span>
                <ArrowRightIcon aria-hidden="true" />
              </Link>
            ) : null}
          </div>
        </Card>

        {/* Right Quick Service Selector Grid */}
        <Card className="lg:col-span-5 flex flex-col justify-between gap-md">
          <div className="flex items-center justify-between gap-sm">
            <div>
              <p className="text-label-sm uppercase text-secondary font-semibold">
                What do you need fixed?
              </p>
              <h2 className="text-h2 font-semibold text-primary mt-xs">
                Choose a Category
              </h2>
            </div>
            <Link
              href="/jobs/new"
              className="inline-flex items-center gap-xs min-h-tap-min px-sm rounded-md text-label-sm font-semibold text-primary border border-border bg-subtle hover:bg-neutral transition-colors shrink-0"
            >
              <span>All</span>
              <ArrowRightIcon aria-hidden="true" />
            </Link>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-sm">
            {SERVICE_TILES.map((tile) => (
              <Link
                key={tile.title}
                href={tile.href}
                className="group rounded-md bg-subtle border border-border hover:border-primary hover:bg-surface p-sm flex items-center gap-sm min-h-tap-min transition-colors"
              >
                <span
                  aria-hidden="true"
                  className="inline-flex items-center justify-center w-tap-min h-tap-min rounded-md bg-surface border border-border text-label-sm font-bold text-primary shrink-0"
                >
                  {tile.code}
                </span>
                <div className="flex flex-col min-w-0 flex-1">
                  <span className="text-body-sm font-semibold text-primary truncate">
                    {tile.title}
                  </span>
                  <span className="text-label-sm text-secondary truncate">
                    {tile.scope}
                  </span>
                </div>
                <span className="text-secondary group-hover:text-primary shrink-0">
                  <ArrowRightIcon aria-hidden="true" />
                </span>
              </Link>
            ))}
          </div>

          <div className="rounded-md bg-subtle border border-border p-sm flex items-center justify-between gap-sm">
            <div className="flex items-center gap-xs min-w-0">
              <span aria-hidden="true" className="text-primary shrink-0">
                <WrenchIcon />
              </span>
              <span className="text-body-sm text-secondary">
                Transparent rate cards before dispatch
              </span>
            </div>
            <Link
              href="/jobs/new"
              className="inline-flex items-center justify-center min-h-tap-min px-sm rounded-md bg-primary text-on-primary text-label-sm font-semibold hover:bg-tertiary-container transition-colors shrink-0"
            >
              Book Now
            </Link>
          </div>
        </Card>
      </section>

      {/* Signed-in Workspace Shortcut */}
      {activeShortcut ? (
        <section aria-label="Account Workspace Shortcut">
          <div className="rounded-lg bg-surface border border-border p-md flex flex-col sm:flex-row sm:items-center justify-between gap-md">
            <div className="flex flex-col gap-xs">
              <span className="text-h3 font-semibold text-primary">
                {activeShortcut.title}
              </span>
              <span className="text-body-sm text-secondary">
                {activeShortcut.description}
              </span>
            </div>
            <Link
              href={activeShortcut.href}
              className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors shrink-0 w-full sm:w-auto"
            >
              <span>{activeShortcut.cta}</span>
              <ArrowRightIcon aria-hidden="true" />
            </Link>
          </div>
        </section>
      ) : null}

      {/* How Giggs Works */}
      <section aria-labelledby="how-it-works-heading" className="flex flex-col gap-md">
        <div className="flex flex-wrap items-center justify-between gap-sm">
          <div>
            <p className="text-label-sm uppercase text-secondary font-semibold">
              Booking Flow
            </p>
            <h2 id="how-it-works-heading" className="text-h2 font-semibold text-primary mt-xs">
              How a {settings.app_name} Visit Works
            </h2>
          </div>
          <Link
            href="/jobs/new"
            className="inline-flex items-center gap-xs min-h-tap-min px-sm rounded-md text-label-sm font-semibold text-primary border border-border bg-surface hover:bg-subtle transition-colors"
          >
            <span>Browse Rate Cards</span>
            <ArrowRightIcon aria-hidden="true" />
          </Link>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-md">
          {HOW_IT_WORKS_STEPS.map((item) => (
            <div
              key={item.step}
              className="rounded-lg bg-surface border border-border p-md md:p-lg flex flex-col gap-sm"
            >
              <span className="inline-flex items-center justify-center w-tap-min h-tap-min rounded-md bg-neutral border border-border text-label-lg font-bold text-primary tabular-nums">
                {item.step}
              </span>
              <h3 className="text-h3 font-semibold text-primary">{item.title}</h3>
              <p className="text-body-sm text-secondary">{item.body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Obsidian Society Drives Spotlight */}
      <Card variant="obsidian" className="grid grid-cols-1 lg:grid-cols-12 gap-lg items-center">
        <div className="lg:col-span-7 flex flex-col gap-sm">
          <div className="flex items-center gap-sm">
            <span className="inline-flex items-center gap-xs rounded-full bg-brand px-sm py-xs text-label-sm font-semibold text-on-primary">
              <DrivesIcon aria-hidden="true" />
              <span>Society Drives</span>
            </span>
          </div>
          <h2 className="text-h2 font-semibold text-on-primary">
            Coordinated repairs for your apartment building
          </h2>
          <p className="text-body-sm text-on-primary">
            Society Admins schedule multi-unit maintenance drives with batched pricing, resident flat verification, and dedicated worker claim windows.
          </p>
        </div>

        <div className="lg:col-span-5 flex flex-col gap-sm">
          <ul className="flex flex-col gap-xs list-none p-0 m-0 text-body-sm text-on-primary">
            <li className="flex items-center gap-xs">
              <CheckIcon aria-hidden="true" />
              <span>RWA-approved residents per flat</span>
            </li>
            <li className="flex items-center gap-xs">
              <CheckIcon aria-hidden="true" />
              <span>Single batched technician visit per building</span>
            </li>
            <li className="flex items-center gap-xs">
              <CheckIcon aria-hidden="true" />
              <span>Same 4-digit arrival OTP and 48h warranty hold</span>
            </li>
          </ul>
          <div className="pt-xs">
            <Link
              href="/drives"
              className="inline-flex items-center justify-center gap-xs min-h-tap-min px-lg rounded-md bg-surface text-primary text-label-lg font-semibold hover:bg-neutral transition-colors w-full sm:w-auto"
            >
              <span>Explore Drives</span>
              <ArrowRightIcon aria-hidden="true" />
            </Link>
          </div>
        </div>
      </Card>

      {/* Three Trust Guarantees */}
      <section aria-labelledby="guarantees-heading" className="flex flex-col gap-md">
        <h2 id="guarantees-heading" className="text-h2 font-semibold text-primary">
          Built-in Safety &amp; Escrow Guarantees
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-md">
          {GUARANTEES.map((item) => {
            const Icon = item.icon;
            return (
              <div
                key={item.title}
                className="rounded-lg bg-surface border border-border p-md flex flex-col gap-sm"
              >
                <span className="inline-flex items-center justify-center w-tap-min h-tap-min rounded-md bg-neutral border border-border text-primary">
                  <Icon aria-hidden="true" />
                </span>
                <h3 className="text-h3 font-semibold text-primary">{item.title}</h3>
                <p className="text-body-sm text-secondary">{item.body}</p>
              </div>
            );
          })}
        </div>
      </section>

      {/* Policy & Support Footer */}
      <footer className="rounded-lg bg-surface border border-border p-md md:p-lg flex flex-col sm:flex-row sm:items-center justify-between gap-md">
        <div className="flex flex-col gap-xs">
          <span className="text-label-lg font-semibold text-primary">
            {settings.app_name} · {settings.city_name}
          </span>
          <span className="text-body-sm text-secondary">
            Verified local dispatch with {MONEY_CONFIG.warrantyHours}-hour warranty reserve.
          </span>
        </div>
        <nav aria-label="Footer policy and support links" className="flex flex-wrap gap-xs">
          <Link
            href="/privacy"
            className="inline-flex items-center min-h-tap-min px-sm rounded-md text-label-sm font-semibold text-secondary hover:text-primary hover:bg-subtle transition-colors"
          >
            Privacy Policy
          </Link>
          <Link
            href="/terms"
            className="inline-flex items-center min-h-tap-min px-sm rounded-md text-label-sm font-semibold text-secondary hover:text-primary hover:bg-subtle transition-colors"
          >
            Terms
          </Link>
          <Link
            href="/refund-policy"
            className="inline-flex items-center min-h-tap-min px-sm rounded-md text-label-sm font-semibold text-secondary hover:text-primary hover:bg-subtle transition-colors"
          >
            Refund &amp; Warranty Policy
          </Link>
          <Link
            href="/contact"
            className="inline-flex items-center min-h-tap-min px-sm rounded-md text-label-sm font-semibold text-secondary hover:text-primary hover:bg-subtle transition-colors"
          >
            Contact
          </Link>
        </nav>
      </footer>
    </div>
  );
}
