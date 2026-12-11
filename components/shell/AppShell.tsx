"use client";

import React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { NAV_ITEMS, type NavItem } from "@/lib/config";
import {
  DEFAULT_PUBLIC_PLATFORM_SETTINGS,
  type PublicPlatformSettingsDto,
} from "@/lib/platform-settings-types";
import type { AppRole } from "@/types/database";
import {
  JobsIcon,
  DrivesIcon,
  MapPinIcon,
  MessagesIcon,
  ProfileIcon,
  WrenchIcon,
} from "./Icons";

function renderIcon(icon: NavItem["icon"]) {
  switch (icon) {
    case "jobs":
      return <JobsIcon aria-hidden="true" />;
    case "drives":
      return <DrivesIcon aria-hidden="true" />;
    case "messages":
      return <MessagesIcon aria-hidden="true" />;
    case "profile":
      return <ProfileIcon aria-hidden="true" />;
  }
}

function isNavItemActive(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function AppShell({
  children,
  settings = DEFAULT_PUBLIC_PLATFORM_SETTINGS,
  actorRole = null,
}: {
  children: React.ReactNode;
  settings?: PublicPlatformSettingsDto;
  actorRole?: AppRole | null;
}) {
  const pathname = usePathname();
  const isWideWorkspace =
    pathname === "/ops" ||
    pathname.startsWith("/ops/") ||
    pathname === "/admin" ||
    pathname.startsWith("/admin/");

  return (
    <div className="min-h-[100dvh] w-full max-w-full overflow-x-clip flex flex-col bg-neutral text-primary">
      {/* Flat White Top Bar */}
      <header className="sticky top-0 h-[var(--top-bar-height)] bg-surface text-primary border-b border-border px-md md:px-lg flex items-center justify-between gap-sm shrink-0 z-20">
        <div className="flex items-center gap-sm min-w-0">
          <Link
            href="/"
            aria-label={`${settings.app_name} Home`}
            className="text-h3 font-bold text-primary inline-flex items-center gap-sm min-h-tap-min min-w-tap-min px-xs rounded-md hover:bg-subtle transition-colors"
          >
            <span
              aria-hidden="true"
              className="w-lg h-lg rounded-sm bg-primary text-on-primary inline-flex items-center justify-center shrink-0"
            >
              <WrenchIcon className="w-[var(--spacing-md)] h-[var(--spacing-md)]" />
            </span>
            <span className="truncate">{settings.app_name}</span>
          </Link>
          <span className="hidden sm:inline-flex items-center gap-xs rounded-full bg-neutral border border-border px-sm py-xs text-label-sm text-secondary font-semibold">
            <MapPinIcon aria-hidden="true" />
            <span>{settings.city_name}</span>
          </span>
        </div>

        <div className="flex items-center gap-sm shrink-0">
          {settings.bookings_enabled && !settings.maintenance_mode ? (
            <Link
              href="/jobs/new"
              className="hidden sm:inline-flex items-center justify-center min-h-tap-min px-md rounded-md bg-primary text-on-primary text-label-sm font-semibold hover:bg-tertiary-container transition-colors"
            >
              Book Service
            </Link>
          ) : null}
          <Link
            href={actorRole ? "/profile" : "/login"}
            className="inline-flex items-center justify-center gap-xs min-h-tap-min min-w-tap-min px-md rounded-md border border-border bg-surface text-primary hover:bg-subtle text-label-sm font-semibold transition-colors"
          >
            <ProfileIcon aria-hidden="true" />
            <span>{actorRole ? "Account" : "Sign In"}</span>
          </Link>
        </div>
      </header>

      <div className="flex flex-1 relative w-full max-w-full overflow-x-clip">
        {/* Tablet Left Rail: 768 to 1023 */}
        <aside
          aria-label="Tablet Navigation"
          className="hidden md:flex lg:hidden flex-col w-[var(--rail-width)] bg-surface border-r border-border shrink-0 z-10"
        >
          <nav className="flex flex-col py-sm px-xs gap-xs items-center w-full">
            {NAV_ITEMS.map((item) => {
              const isActive = isNavItemActive(pathname, item.href);
              return (
                <Link
                  key={item.id}
                  href={item.href}
                  aria-label={item.label}
                  aria-current={isActive ? "page" : undefined}
                  className={`w-full min-h-tap-min min-w-tap-min flex flex-col items-center justify-center rounded-md p-xs text-center transition-colors border ${
                    isActive
                      ? "text-primary bg-neutral border-border font-semibold"
                      : "text-secondary border-transparent hover:text-primary hover:bg-subtle"
                  }`}
                >
                  <span className="shrink-0">{renderIcon(item.icon)}</span>
                  <span className="text-label-sm mt-xs">{item.label}</span>
                </Link>
              );
            })}
          </nav>
        </aside>

        {/* Desktop Sidebar: 1024 and up */}
        <aside
          aria-label="Desktop Navigation"
          className="hidden lg:flex flex-col w-[var(--sidebar-width)] bg-surface border-r border-border shrink-0 z-10 p-md gap-lg"
        >
          <nav className="flex flex-col gap-xs">
            {NAV_ITEMS.map((item) => {
              const isActive = isNavItemActive(pathname, item.href);
              return (
                <Link
                  key={item.id}
                  href={item.href}
                  aria-label={item.label}
                  aria-current={isActive ? "page" : undefined}
                  className={`flex items-center gap-md min-h-tap-min min-w-tap-min px-md rounded-md transition-colors ${
                    isActive
                      ? "text-primary bg-neutral font-semibold border-l-4 border-primary"
                      : "text-secondary hover:text-primary hover:bg-subtle"
                  }`}
                >
                  <span className="shrink-0">{renderIcon(item.icon)}</span>
                  <span className="text-body-md">{item.label}</span>
                </Link>
              );
            })}
          </nav>

          <div className="mt-auto pt-md border-t border-border flex flex-col gap-xs">
            <p className="text-label-sm uppercase text-secondary font-semibold px-sm">
              {actorRole === "super_admin" || actorRole === "worker"
                ? "Workspaces"
                : "Get Started"}
            </p>
            {actorRole === "worker" || actorRole === "super_admin" ? (
              <Link
                href="/worker"
                className={`flex items-center justify-between min-h-tap-min px-sm rounded-md text-body-sm font-semibold transition-colors ${
                  isNavItemActive(pathname, "/worker")
                    ? "bg-neutral text-primary font-semibold"
                    : "text-secondary hover:text-primary hover:bg-subtle"
                }`}
              >
                <span>Worker App</span>
              </Link>
            ) : null}
            {actorRole === "super_admin" ? (
              <>
                <Link
                  href="/ops"
                  className={`flex items-center justify-between min-h-tap-min px-sm rounded-md text-body-sm font-semibold transition-colors ${
                    isNavItemActive(pathname, "/ops")
                      ? "bg-neutral text-primary font-semibold"
                      : "text-secondary hover:text-primary hover:bg-subtle"
                  }`}
                >
                  <span>Ops Console</span>
                </Link>
                <Link
                  href="/admin"
                  className={`flex items-center justify-between min-h-tap-min px-sm rounded-md text-body-sm font-semibold transition-colors ${
                    isNavItemActive(pathname, "/admin")
                      ? "bg-neutral text-primary font-semibold"
                      : "text-secondary hover:text-primary hover:bg-subtle"
                  }`}
                >
                  <span>Company Admin</span>
                </Link>
              </>
            ) : null}
            {!actorRole ? (
              <Link
                href="/login"
                className="flex items-center justify-between min-h-tap-min px-sm rounded-md text-body-sm font-semibold text-secondary hover:text-primary hover:bg-subtle transition-colors"
              >
                <span>Join as Customer or Worker</span>
              </Link>
            ) : null}
            {actorRole === "customer" || actorRole === "society_admin" ? (
              <Link
                href="/jobs/new"
                className="flex items-center justify-between min-h-tap-min px-sm rounded-md text-body-sm font-semibold text-secondary hover:text-primary hover:bg-subtle transition-colors"
              >
                <span>Book a New Service</span>
              </Link>
            ) : null}
          </div>
        </aside>

        {/* Main Content Area */}
        <main className="flex-1 flex flex-col min-w-0 pb-[var(--bottom-nav-height)] md:pb-0 w-full max-w-full overflow-x-clip">
          {settings.maintenance_mode ? (
            <div
              role="status"
              className="bg-warning-container text-on-warning-container border-b border-warning px-md md:px-lg py-sm text-body-sm font-semibold"
            >
              Platform maintenance mode is active. New bookings and drives are paused while company admins apply updates.
            </div>
          ) : null}
          {settings.announcement_banner ? (
            <div
              role="status"
              className="bg-brand-container text-on-brand-container border-b border-brand px-md md:px-lg py-sm text-body-sm font-semibold"
            >
              {settings.announcement_banner}
            </div>
          ) : null}
          <div
            className={`w-full mx-auto p-md md:p-lg lg:p-xl ${
              isWideWorkspace ? "" : "max-w-[var(--workspace-max-width)]"
            }`.trim()}
          >
            {children}
          </div>
        </main>
      </div>

      {/* Mobile Bottom Tab Bar (4 items: Jobs, Drives, Messages, Profile) */}
      <nav
        aria-label="Mobile Bottom Navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 h-[var(--bottom-nav-height)] bg-surface border-t border-border z-30 flex items-center justify-around px-xs"
        style={{ paddingBottom: "env(safe-area-inset-bottom, 0)" }}
      >
        {NAV_ITEMS.map((item) => {
          const isActive = isNavItemActive(pathname, item.href);
          return (
            <Link
              key={item.id}
              href={item.href}
              aria-label={item.label}
              aria-current={isActive ? "page" : undefined}
              className={`flex-1 min-h-tap-min min-w-tap-min flex flex-col items-center justify-center p-xs border-t-2 transition-colors ${
                isActive
                  ? "text-primary font-semibold border-primary"
                  : "text-secondary border-transparent"
              }`}
            >
              <span className="shrink-0">{renderIcon(item.icon)}</span>
              <span className="text-label-sm mt-xs">{item.label}</span>
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
