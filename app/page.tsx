import Link from "next/link";
import {
  ArrowRightIcon,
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
import { getPublicPlatformSettings } from "@/lib/platform-settings";

export const dynamic = "force-dynamic";

const SERVICE_CATEGORIES = [
  {
    title: "Plumbing Repairs",
    subtitle: "Tap, mixer, cistern, and concealed leak fixes.",
    href: "/jobs/new?q=Plumbing",
    tag: "Plumbing",
  },
  {
    title: "Electrical Work",
    subtitle: "Switches, MCB boards, fans, and inverter wiring.",
    href: "/jobs/new?q=Electrical",
    tag: "Electrical",
  },
  {
    title: "Carpentry & Doors",
    subtitle: "Hinges, locks, door alignment, and shelf fittings.",
    href: "/jobs/new?q=Carpentry",
    tag: "Carpentry",
  },
  {
    title: "Emergency Leaks",
    subtitle: "Urgent pipe shutoff and valve replacements.",
    href: "/jobs/new?q=Leak",
    tag: "On-Demand",
  },
  {
    title: "Society Drives",
    subtitle: "Batched building visits coordinated with your RWA.",
    href: "/drives",
    tag: "RWA Batch",
  },
  {
    title: "All Catalog Services",
    subtitle: "Browse verified Jaipur services with transparent pricing.",
    href: "/jobs/new",
    tag: "Catalog",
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
    title: "48-Hour 8% Warranty Hold",
    body: "A warranty reserve stays protected for 48 hours after completion for verified claims.",
    icon: ShieldIcon,
  },
] as const;

const WORKSPACE_LINKS = [
  {
    title: "Customer Bookings",
    description: "Track live jobs, OTPs, and warranty protection.",
    href: "/jobs",
  },
  {
    title: "Worker Dispatch",
    description: "Claim nearby offers, verify OTP, and inspect payouts.",
    href: "/worker",
  },
  {
    title: "RWA Drives",
    description: "Join or coordinate apartment society service drives.",
    href: "/drives",
  },
  {
    title: "Sign In / Profile",
    description: "WhatsApp OTP sign-in, onboarding, and account role.",
    href: "/login",
  },
] as const;

export default async function HomePage() {
  const settings = await getPublicPlatformSettings();

  return (
    <div className="flex flex-col gap-lg">
      {/* Hero + Search Bar */}
      <Card className="flex flex-col gap-md">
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
              placeholder="Search tap repair, switchboard, lock fitting..."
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
      </Card>

      {/* Service Categories Grid */}
      <section aria-labelledby="categories-heading" className="flex flex-col gap-md">
        <div className="flex flex-wrap items-center justify-between gap-sm">
          <h2 id="categories-heading" className="text-h2 font-semibold text-primary">
            Book by Category
          </h2>
          <Link
            href="/jobs/new"
            className="inline-flex items-center gap-xs min-h-tap-min px-sm rounded-md text-label-sm font-semibold text-primary border border-border bg-surface hover:bg-subtle transition-colors"
          >
            <span>Full Service Catalog</span>
            <ArrowRightIcon aria-hidden="true" />
          </Link>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-md">
          {SERVICE_CATEGORIES.map((cat) => (
            <Link
              key={cat.title}
              href={cat.href}
              className="group rounded-lg bg-surface border border-border hover:border-border-strong p-md flex flex-col justify-between gap-md min-h-tap-min transition-colors"
            >
              <div className="flex flex-col gap-xs">
                <div className="flex items-center justify-between gap-sm">
                  <span className="inline-flex items-center justify-center w-xl h-xl rounded-md bg-neutral border border-border text-primary">
                    <WrenchIcon aria-hidden="true" />
                  </span>
                  <span className="text-label-sm font-semibold text-secondary">
                    {cat.tag}
                  </span>
                </div>
                <h3 className="text-h3 font-semibold text-primary mt-xs">
                  {cat.title}
                </h3>
                <p className="text-body-sm text-secondary">{cat.subtitle}</p>
              </div>
              <span className="inline-flex items-center gap-xs text-label-sm font-semibold text-primary">
                <span>Open</span>
                <ArrowRightIcon aria-hidden="true" />
              </span>
            </Link>
          ))}
        </div>
      </section>

      {/* Obsidian Society Drives Spotlight */}
      <Card variant="obsidian" className="flex flex-col md:flex-row md:items-center justify-between gap-lg">
        <div className="flex flex-col gap-xs max-w-[var(--prose-max-width)]">
          <div className="flex items-center gap-sm">
            <span className="inline-flex items-center gap-xs rounded-full bg-brand px-sm py-xs text-label-sm font-semibold text-on-primary">
              <DrivesIcon aria-hidden="true" />
              <span>Society Drives</span>
            </span>
          </div>
          <h2 className="text-h2 font-semibold text-on-primary mt-xs">
            Coordinated repairs for your apartment building
          </h2>
          <p className="text-body-sm text-on-primary">
            Society Admins schedule multi-unit maintenance drives with discounted batch pricing and dedicated worker claim windows.
          </p>
        </div>
        <div className="shrink-0">
          <Link
            href="/drives"
            className="inline-flex items-center justify-center gap-xs min-h-tap-min px-lg rounded-md bg-surface text-primary text-label-lg font-semibold hover:bg-neutral transition-colors w-full md:w-auto"
          >
            <span>Explore Drives</span>
            <ArrowRightIcon aria-hidden="true" />
          </Link>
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

      {/* Quick Role Portals */}
      <section aria-labelledby="portals-heading" className="flex flex-col gap-md">
        <h2 id="portals-heading" className="text-h2 font-semibold text-primary">
          Portals &amp; Accounts
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-md">
          {WORKSPACE_LINKS.map((portal) => (
            <Link
              key={portal.href}
              href={portal.href}
              className="rounded-lg bg-surface border border-border hover:border-border-strong p-md flex flex-col justify-between gap-sm min-h-tap-min transition-colors"
            >
              <div className="flex flex-col gap-xs">
                <h3 className="text-h3 font-semibold text-primary">{portal.title}</h3>
                <p className="text-body-sm text-secondary">{portal.description}</p>
              </div>
              <span className="inline-flex items-center gap-xs text-label-sm font-semibold text-primary">
                <span>Go</span>
                <ArrowRightIcon aria-hidden="true" />
              </span>
            </Link>
          ))}
        </div>
      </section>

      {/* Policy & Support Footer */}
      <footer className="rounded-lg bg-surface border border-border p-md md:p-lg flex flex-col sm:flex-row sm:items-center justify-between gap-md">
        <div className="flex flex-col gap-xs">
          <span className="text-label-lg font-semibold text-primary">
            {settings.app_name} · {settings.city_name}
          </span>
          <span className="text-body-sm text-secondary">
            Verified local dispatch with 48-hour warranty reserve.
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
