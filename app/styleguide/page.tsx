"use client";

import React, { useState } from "react";
import {
  CheckIcon,
  AlertIcon,
  ShieldIcon,
  DrivesIcon,
} from "@/components/shell/Icons";
import { Badge } from "@/components/ui/Badge";

export default function StyleguidePage() {
  const [inputValue, setInputValue] = useState("");

  return (
    <div className="flex flex-col gap-xl pb-2xl">
      {/* Header */}
      <div className="flex flex-col gap-xs">
        <span className="text-label-sm uppercase text-secondary font-semibold">
          Urban Utility System
        </span>
        <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
          Giggs Design System Styleguide
        </h1>
        <p className="text-body-md text-secondary">
          Comprehensive catalog of all tokens, typography, shapes, and component states specified in DESIGN.md.
        </p>
      </div>

      {/* 1. Buttons Section */}
      <section aria-labelledby="buttons-heading" className="flex flex-col gap-md">
        <h2 id="buttons-heading" className="text-h2 font-semibold text-primary border-b border-border pb-xs">
          Buttons &amp; Actions
        </h2>

        {/* Primary Buttons */}
        <div className="flex flex-col gap-sm">
          <h3 className="text-h3 font-semibold text-secondary">Primary Button</h3>
          <div className="flex flex-wrap gap-md items-center">
            <button
              type="button"
              data-testid="primary-button-default"
              className="min-h-tap-min h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold transition-colors hover:bg-tertiary-container"
            >
              Default
            </button>
            <button
              type="button"
              data-state="hover"
              className="min-h-tap-min h-tap-min px-md py-sm rounded-md bg-tertiary-container text-on-tertiary text-label-lg font-semibold"
            >
              Hover State
            </button>
            <button
              type="button"
              data-state="pressed"
              className="min-h-tap-min h-tap-min px-md py-sm rounded-md bg-tertiary-container text-on-tertiary text-label-lg font-semibold ring-2 ring-border-strong"
            >
              Pressed State
            </button>
            <button
              type="button"
              disabled
              className="min-h-tap-min h-tap-min px-md py-sm rounded-md bg-disabled text-on-disabled text-label-lg font-semibold cursor-not-allowed"
            >
              Disabled State
            </button>
            <button
              type="button"
              aria-busy="true"
              className="min-h-tap-min h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold flex items-center gap-sm"
            >
              <svg className="animate-spin w-[var(--spinner-size)] h-[var(--spinner-size)] text-on-tertiary" fill="none" viewBox="0 0 24 24" aria-hidden="true">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
              </svg>
              <span>Loading...</span>
            </button>
          </div>
        </div>

        {/* Secondary Buttons */}
        <div className="flex flex-col gap-sm mt-sm">
          <h3 className="text-h3 font-semibold text-secondary">Secondary Button</h3>
          <div className="flex flex-wrap gap-md items-center">
            <button
              type="button"
              className="min-h-tap-min h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold transition-colors hover:bg-neutral"
            >
              Secondary Default
            </button>
            <button
              type="button"
              data-state="hover"
              className="min-h-tap-min h-tap-min px-md py-sm rounded-md bg-neutral text-primary border border-border-strong text-label-lg font-semibold"
            >
              Secondary Hover
            </button>
            <button
              type="button"
              disabled
              className="min-h-tap-min h-tap-min px-md py-sm rounded-md bg-disabled text-on-disabled border border-border text-label-lg font-semibold cursor-not-allowed"
            >
              Secondary Disabled
            </button>
          </div>
        </div>

        {/* Danger & SOS Buttons */}
        <div className="flex flex-col gap-sm mt-sm">
          <h3 className="text-h3 font-semibold text-secondary">Danger &amp; SOS</h3>
          <div className="flex flex-wrap gap-md items-center">
            <button
              type="button"
              className="min-h-tap-min h-tap-min px-md py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold transition-colors"
            >
              Danger Action
            </button>
            <button
              type="button"
              aria-label="Emergency SOS Assistance"
              className="w-[var(--sos-size)] h-[var(--sos-size)] rounded-full bg-danger text-on-danger font-bold text-label-lg flex items-center justify-center shrink-0"
            >
              SOS
            </button>
          </div>
        </div>
      </section>

      {/* 2. Badges Section */}
      <section aria-labelledby="badges-heading" className="flex flex-col gap-md">
        <h2 id="badges-heading" className="text-h2 font-semibold text-primary border-b border-border pb-xs">
          Badges &amp; Status
        </h2>
        <div className="flex flex-wrap gap-md items-center">
          <Badge variant="success" icon={<CheckIcon aria-hidden="true" />}>
            Success Badge
          </Badge>
          <span className="inline-flex items-center gap-xs px-sm py-xs rounded-full bg-success text-on-success text-label-sm font-semibold">
            <ShieldIcon aria-hidden="true" /> Verified KYC
          </span>
          <Badge variant="brand" icon={<DrivesIcon aria-hidden="true" />}>
            Society Drive Batch
          </Badge>
          <Badge variant="obsidian">Obsidian Pill</Badge>
          <Badge variant="warning" icon={<AlertIcon aria-hidden="true" />}>
            Attention Required
          </Badge>
          <Badge variant="danger" icon={<AlertIcon aria-hidden="true" />}>
            Dispute Open
          </Badge>
        </div>
      </section>

      {/* 3. Form Inputs Section */}
      <section aria-labelledby="inputs-heading" className="flex flex-col gap-md">
        <h2 id="inputs-heading" className="text-h2 font-semibold text-primary border-b border-border pb-xs">
          Form Input Fields
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-lg">
          {/* Default Input */}
          <div className="flex flex-col gap-xs">
            <label htmlFor="input-default" className="text-label-sm font-semibold text-primary">
              Customer Full Name
            </label>
            <input
              id="input-default"
              type="text"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              placeholder="e.g. Rahul Sharma"
              className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary placeholder:text-secondary transition-colors focus:border-tertiary"
            />
            <span className="text-body-sm text-secondary">As shown on government ID.</span>
          </div>

          {/* Disabled Input */}
          <div className="flex flex-col gap-xs">
            <label htmlFor="input-disabled" className="text-label-sm font-semibold text-secondary">
              Society Code (Locked)
            </label>
            <input
              id="input-disabled"
              type="text"
              disabled
              value="SOCIETY-JAI-04"
              className="min-h-tap-min px-md rounded-md bg-neutral border border-border text-body-md text-secondary cursor-not-allowed"
            />
            <span className="text-body-sm text-secondary">Approved by society admin.</span>
          </div>

          {/* Error Input */}
          <div className="flex flex-col gap-xs">
            <label htmlFor="input-error" className="text-label-sm font-semibold text-danger">
              Phone Number
            </label>
            <input
              id="input-error"
              type="tel"
              defaultValue="98765"
              aria-invalid="true"
              aria-describedby="input-error-msg"
              className="min-h-tap-min px-md rounded-md bg-surface border border-danger text-body-md text-primary"
            />
            <span id="input-error-msg" className="text-body-sm text-danger flex items-center gap-xs">
              <AlertIcon aria-hidden="true" />
              <span>Enter a valid 10-digit Indian phone number</span>
            </span>
          </div>
        </div>
      </section>

      {/* 4. Cards & Money Section */}
      <section aria-labelledby="cards-heading" className="flex flex-col gap-md">
        <h2 id="cards-heading" className="text-h2 font-semibold text-primary border-b border-border pb-xs">
          Cards, Money &amp; Offer Card
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-lg">
          {/* Default Info Card */}
          <div className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col justify-between gap-md">
            <div>
              <div className="flex items-center justify-between gap-sm">
                <span className="text-label-sm text-secondary uppercase">Service Booking</span>
                <Badge variant="success" icon={<CheckIcon aria-hidden="true" />}>
                  Completed
                </Badge>
              </div>
              <h3 className="text-h3 font-semibold text-primary mt-xs">
                Plumbing - Pipe Leakage Repair
              </h3>
              <p className="text-body-sm text-secondary mt-xs">
                48-hour warranty active until tomorrow 18:00 IST. Worker received payment with held slice reserved.
              </p>
            </div>
            <div className="flex items-baseline justify-between border-t border-border pt-md">
              <span className="text-body-sm text-secondary">Total Paid:</span>
              <span className="text-money font-bold text-primary tabular-nums">
                ₹850.00
              </span>
            </div>
          </div>

          {/* Offer Card (Worker Perspective) */}
          <div className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col justify-between gap-md">
            <div>
              <div className="flex items-center justify-between gap-sm">
                <span className="text-label-sm text-primary font-semibold">Dispatch Wave 1</span>
                <span className="text-body-sm text-secondary tabular-nums">Expires in 42s</span>
              </div>
              <h3 className="text-h3 font-semibold text-primary mt-xs">
                Electrician - Switchboard Replacement
              </h3>
              <p className="text-body-sm text-secondary mt-xs">
                Approx. 1.2 km away • Vaishali Nagar, Jaipur
              </p>
            </div>
            <div className="flex items-center justify-between gap-md border-t border-border pt-md">
              <div>
                <span className="text-body-sm text-secondary block">Worker Payout:</span>
                <span className="text-money font-bold text-primary tabular-nums">
                  ₹500.00
                </span>
              </div>
              <button
                type="button"
                className="min-h-tap-min h-tap-min px-lg rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold transition-colors hover:bg-tertiary-container"
              >
                Claim Job
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* 5. Typography Scale Section */}
      <section aria-labelledby="typography-heading" className="flex flex-col gap-md">
        <h2 id="typography-heading" className="text-h2 font-semibold text-primary border-b border-border pb-xs">
          Typography Scale
        </h2>
        <div className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
          <div>
            <span className="text-label-sm text-secondary block">h1-lg (Desktop Heading)</span>
            <span data-testid="token-h1-lg" className="text-h1-lg font-bold text-primary">
              Reliable Home Services
            </span>
          </div>
          <div>
            <span className="text-label-sm text-secondary block">h1 (Mobile Heading)</span>
            <span data-testid="token-h1" className="text-h1 font-bold text-primary">
              Book a Certified Electrician
            </span>
          </div>
          <div>
            <span className="text-label-sm text-secondary block">h2 (Section Heading)</span>
            <span className="text-h2 font-semibold text-primary">
              Active Society Drives in Your Area
            </span>
          </div>
          <div>
            <span className="text-label-sm text-secondary block">h3 (Card Title)</span>
            <span className="text-h3 font-semibold text-primary">
              48-Hour Warranty Protection Plan
            </span>
          </div>
          <div>
            <span className="text-label-sm text-secondary block">body-md (Base Body Text)</span>
            <p data-testid="token-body-md" className="text-body-md text-primary">
              Every job completed through Giggs includes atomic first-claim dispatch, on-site arrival OTP verification, and an automated split reserve to protect both workers and customers.
            </p>
          </div>
          <div>
            <span className="text-label-sm text-secondary block">label-lg</span>
            <span data-testid="token-label-lg" className="text-label-lg font-semibold text-primary">
              Action Label Text
            </span>
          </div>
          <div>
            <span className="text-label-sm text-secondary block">label-sm</span>
            <span data-testid="token-label-sm" className="text-label-sm font-semibold text-secondary">
              Caption / Badge Label Text
            </span>
          </div>
          <div>
            <span className="text-label-sm text-secondary block">money (Tabular Rupees)</span>
            <span data-testid="token-money" className="text-money font-bold text-primary tabular-nums">
              ₹1,25,000.00
            </span>
          </div>
        </div>
      </section>

      {/* 6. Inline link text sample (for Playwright link touch exemption test) */}
      <section aria-labelledby="inline-links-heading" className="flex flex-col gap-sm">
        <h2 id="inline-links-heading" className="text-h2 font-semibold text-primary">
          Policy Notes &amp; Links
        </h2>
        <p className="text-body-md text-secondary">
          Need help? Read our{" "}
          <a href="#terms" className="text-primary underline font-semibold">
            warranty terms and conditions
          </a>{" "}
          or contact platform ops.
        </p>
      </section>
    </div>
  );
}
