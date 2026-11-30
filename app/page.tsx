import Link from "next/link";

export default function HomePage() {
  return (
    <div className="flex flex-col gap-lg">
      <div className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border shadow-xs">
        <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
          Welcome to Giggs
        </h1>
        <p className="text-body-md text-secondary mt-sm">
          A dependable marketplace for home-service workers with instant waves dispatch and a 48-hour warranty reserve.
        </p>
        <div className="mt-md">
          <Link
            href="/styleguide"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold transition-colors hover:bg-tertiary-container"
          >
            Explore Design System Styleguide
          </Link>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-md">
        <div className="rounded-lg bg-surface p-md border-[1px] border-border">
          <h2 className="text-h2 font-semibold text-primary">
            On-Demand Dispatch
          </h2>
          <p className="text-body-sm text-secondary mt-xs">
            Verified local plumbers, electricians, and carpenters dispatched in waves directly to your doorstep.
          </p>
        </div>

        <div className="rounded-lg bg-surface p-md border-[1px] border-border">
          <h2 className="text-h2 font-semibold text-primary">
            Society Drives
          </h2>
          <p className="text-body-sm text-secondary mt-xs">
            Batched demand per building for lower rates and coordinated resident assistance.
          </p>
        </div>
      </div>
    </div>
  );
}
