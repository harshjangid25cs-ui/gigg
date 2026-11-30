import Link from "next/link";

export default function NotFound() {
  return (
    <div className="flex flex-col items-center justify-center py-2xl text-center gap-md p-md">
      <div className="rounded-lg bg-surface border-[1px] border-border p-xl w-full">
        <h1 className="text-h1 font-bold text-primary">
          404 - Page Not Found
        </h1>
        <p className="text-body-md text-secondary mt-sm">
          The requested page could not be found. Please check the URL or return to home.
        </p>
        <div className="mt-lg">
          <Link
            href="/"
            className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold transition-colors hover:bg-tertiary-container"
          >
            Return to Home
          </Link>
        </div>
      </div>
    </div>
  );
}
