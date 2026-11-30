"use client";

import React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { NAV_ITEMS, type NavItem } from "@/lib/config";
import {
  HomeIcon,
  JobsIcon,
  DrivesIcon,
  MessagesIcon,
  ProfileIcon,
} from "./Icons";

function renderIcon(icon: NavItem["icon"]) {
  switch (icon) {
    case "home":
      return <HomeIcon aria-hidden="true" />;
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

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();

  return (
    <div className="min-h-[100dvh] w-full max-w-full overflow-x-hidden flex flex-col bg-neutral text-primary">
      {/* Top Bar */}
      <header className="h-[var(--top-bar-height)] bg-primary text-on-primary px-md flex items-center justify-between shrink-0 z-20">
        <div className="flex items-center gap-sm">
          <Link
            href="/"
            aria-label="Giggs Home"
            className="text-h3 font-semibold text-on-primary flex items-center min-h-tap-min px-sm"
          >
            Giggs
          </Link>
        </div>
        <div className="flex items-center gap-sm">
          <Link
            href="/styleguide"
            aria-label="Design System Styleguide"
            className="text-label-sm text-on-primary min-h-tap-min flex items-center px-sm rounded-sm border-[1px] border-on-primary"
          >
            Styleguide
          </Link>
        </div>
      </header>

      <div className="flex flex-1 relative w-full max-w-full overflow-x-hidden">
        {/* Tablet Left Rail: 768 to 1023 */}
        <aside
          aria-label="Tablet Navigation"
          className="hidden md:flex lg:hidden flex-col w-[var(--rail-width)] bg-surface border-r-[1px] border-border shrink-0 z-10"
        >
          <nav className="flex flex-col py-sm gap-xs items-center w-full">
            {NAV_ITEMS.map((item) => {
              const isActive = pathname === item.href;
              return (
                <Link
                  key={item.id}
                  href={item.href}
                  aria-label={item.label}
                  aria-current={isActive ? "page" : undefined}
                  className={`w-full min-h-tap-min min-w-tap-min flex flex-col items-center justify-center rounded-md p-xs text-center transition-colors ${
                    isActive
                      ? "text-tertiary bg-neutral font-semibold"
                      : "text-secondary hover:text-primary"
                  }`}
                >
                  <span className="shrink-0">{renderIcon(item.icon)}</span>
                  <span className="text-label-sm mt-xs">
                    {item.label}
                  </span>
                </Link>
              );
            })}
          </nav>
        </aside>

        {/* Desktop Sidebar: 1024 and up */}
        <aside
          aria-label="Desktop Navigation"
          className="hidden lg:flex flex-col w-[var(--sidebar-width)] bg-surface border-r-[1px] border-border shrink-0 z-10"
        >
          <nav className="flex flex-col p-md gap-xs">
            {NAV_ITEMS.map((item) => {
              const isActive = pathname === item.href;
              return (
                <Link
                  key={item.id}
                  href={item.href}
                  aria-label={item.label}
                  aria-current={isActive ? "page" : undefined}
                  className={`flex items-center gap-md min-h-tap-min min-w-tap-min px-md rounded-md transition-colors ${
                    isActive
                      ? "text-tertiary bg-neutral font-semibold border-l-[3px] border-tertiary"
                      : "text-secondary hover:text-primary hover:bg-neutral"
                  }`}
                >
                  <span className="shrink-0">{renderIcon(item.icon)}</span>
                  <span className="text-body-md">
                    {item.label}
                  </span>
                </Link>
              );
            })}
          </nav>
        </aside>

        {/* Main Content Area */}
        <main className="flex-1 flex flex-col min-w-0 pb-[var(--bottom-nav-height)] md:pb-0 w-full max-w-full overflow-x-hidden">
          <div className="w-full mx-auto p-md md:p-lg lg:p-xl">
            {children}
          </div>
        </main>
      </div>

      {/* Mobile Bottom Tab Bar */}
      <nav
        aria-label="Mobile Bottom Navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 h-[var(--bottom-nav-height)] bg-surface border-t-[1px] border-border z-30 flex items-center justify-around px-xs"
        style={{ paddingBottom: "env(safe-area-inset-bottom, 0)" }}
      >
        {NAV_ITEMS.map((item) => {
          const isActive = pathname === item.href;
          return (
            <Link
              key={item.id}
              href={item.href}
              aria-label={item.label}
              aria-current={isActive ? "page" : undefined}
              className={`flex-1 min-h-tap-min min-w-tap-min flex flex-col items-center justify-center p-xs transition-colors ${
                isActive
                  ? "text-tertiary font-semibold"
                  : "text-secondary"
              }`}
            >
              <span className="shrink-0">{renderIcon(item.icon)}</span>
              <span className="text-label-sm mt-xs">
                {item.label}
              </span>
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
