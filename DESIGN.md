---
version: alpha
name: Giggs
description: Mobile-first design system for a trusted home-services marketplace used on every screen from small phones to desktop.
colors:
  primary: "#09090B"
  on-primary: "#FFFFFF"
  secondary: "#52525B"
  tertiary: "#09090B"
  tertiary-container: "#27272A"
  on-tertiary: "#FFFFFF"
  neutral: "#F4F4F5"
  surface: "#FFFFFF"
  subtle: "#FAFAFA"
  border: "#E4E4E7"
  border-strong: "#D4D4D8"
  brand: "#4F46E5"
  brand-container: "#EEF2FF"
  on-brand-container: "#312E81"
  success: "#15803D"
  on-success: "#FFFFFF"
  success-container: "#DCFCE7"
  on-success-container: "#14532D"
  warning: "#B45309"
  warning-container: "#FEF3C7"
  on-warning-container: "#78350F"
  danger: "#B91C1C"
  on-danger: "#FFFFFF"
  danger-container: "#FEE2E2"
  on-danger-container: "#7F1D1D"
  disabled: "#E4E4E7"
  on-disabled: "#52525B"
typography:
  h1:
    fontFamily: Inter
    fontSize: 1.75rem
    fontWeight: 700
    lineHeight: 2.25rem
  h1-lg:
    fontFamily: Inter
    fontSize: 2.5rem
    fontWeight: 700
    lineHeight: 3rem
  h2:
    fontFamily: Inter
    fontSize: 1.375rem
    fontWeight: 600
    lineHeight: 1.875rem
  h3:
    fontFamily: Inter
    fontSize: 1.125rem
    fontWeight: 600
    lineHeight: 1.625rem
  body-lg:
    fontFamily: Inter
    fontSize: 1.125rem
    fontWeight: 400
    lineHeight: 1.75rem
  body-md:
    fontFamily: Inter
    fontSize: 1rem
    fontWeight: 400
    lineHeight: 1.5rem
  body-sm:
    fontFamily: Inter
    fontSize: 0.875rem
    fontWeight: 400
    lineHeight: 1.25rem
  label-lg:
    fontFamily: Inter
    fontSize: 1rem
    fontWeight: 600
    lineHeight: 1.5rem
  label-sm:
    fontFamily: Inter
    fontSize: 0.75rem
    fontWeight: 600
    lineHeight: 1rem
    letterSpacing: 0.02em
  money:
    fontFamily: Inter
    fontSize: 1.5rem
    fontWeight: 700
    lineHeight: 2rem
    fontFeature: "tnum"
rounded:
  sm: 6px
  md: 10px
  lg: 14px
  full: 9999px
spacing:
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 32px
  2xl: 48px
  tap-min: 48px
components:
  page:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.primary}"
    typography: "{typography.body-md}"
  top-bar:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    typography: "{typography.h3}"
    height: 56px
    padding: 0 16px
  nav-item:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.secondary}"
    typography: "{typography.label-sm}"
    height: 64px
  nav-item-active:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    typography: "{typography.label-sm}"
    height: 64px
  button-primary:
    backgroundColor: "{colors.tertiary}"
    textColor: "{colors.on-tertiary}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    height: 48px
    padding: 12px 20px
  button-primary-hover:
    backgroundColor: "{colors.tertiary-container}"
    textColor: "{colors.on-tertiary}"
  button-primary-disabled:
    backgroundColor: "{colors.disabled}"
    textColor: "{colors.on-disabled}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    height: 48px
    padding: 12px 20px
  button-danger:
    backgroundColor: "{colors.danger}"
    textColor: "{colors.on-danger}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    height: 48px
    padding: 12px 20px
  sos-button:
    backgroundColor: "{colors.danger}"
    textColor: "{colors.on-danger}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.full}"
    size: 56px
  input-field:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    height: 48px
    padding: 12px 16px
  divider:
    backgroundColor: "{colors.border}"
    height: 1px
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    typography: "{typography.body-md}"
    rounded: "{rounded.lg}"
    padding: 16px
  card-muted-text:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.secondary}"
    typography: "{typography.body-sm}"
  price-tag:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    typography: "{typography.money}"
  badge-success:
    backgroundColor: "{colors.success-container}"
    textColor: "{colors.on-success-container}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: 4px 10px
  badge-verified:
    backgroundColor: "{colors.success}"
    textColor: "{colors.on-success}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: 4px 10px
  badge-warning:
    backgroundColor: "{colors.warning-container}"
    textColor: "{colors.on-warning-container}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: 4px 10px
  status-warning:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.warning}"
    typography: "{typography.label-sm}"
  badge-brand:
    backgroundColor: "{colors.brand-container}"
    textColor: "{colors.on-brand-container}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: 4px 10px
  drive-pill:
    backgroundColor: "{colors.brand}"
    textColor: "{colors.on-primary}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: 4px 10px
  surface-subtle:
    backgroundColor: "{colors.subtle}"
    textColor: "{colors.primary}"
    typography: "{typography.body-sm}"
  divider-strong:
    backgroundColor: "{colors.border-strong}"
    height: 1px
  badge-danger:
    backgroundColor: "{colors.danger-container}"
    textColor: "{colors.on-danger-container}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: 4px 10px
---

## Overview

Giggs should feel like a dependable neighbor: calm, direct, and easy to read at a glance. People use it to let a stranger into their home and to earn their living, so trust and clarity matter more than decoration.

Who uses it, and where:
- **Customers** book help on mid-range phones, often on slow or patchy networks.
- **Workers** use a phone outdoors in bright light, often with one hand, between jobs.
- **Society admins** switch between phone and laptop.
- **Ops** work on a desktop with tables and queues.

Design goals, in priority order: readable in sunlight, usable one-handed, honest about money and status, fast on slow devices, identical meaning on every screen size. Design for the smallest screen first and add space and columns as the screen grows. This system is original to Giggs and does not copy any other product's look.

## Colors

High-contrast obsidian ink for primary text and actions on crisp white surfaces over a cool neutral zinc canvas, paired with indigo for batched Society Drives and clear semantic status colors.

- **Primary (#09090B):** headlines, body text, and the primary action fill (`#FFFFFF` text).
- **Secondary (#52525B):** supporting text, inactive navigation, captions. Still passes AA on white.
- **Tertiary (#09090B):** interactive action/focus anchor, active navigation, links. Hover and pressed use **Tertiary container (#27272A)**.
- **Neutral (#F4F4F5):** page canvas. **Surface (#FFFFFF):** flat white cards, top bar, inputs, sheets. **Subtle (#FAFAFA):** recessed header/table bands. **Border (#E4E4E7) / Border strong (#D4D4D8):** 1px outlines on cards, inputs, and secondary buttons.
- **Brand (#4F46E5) / Brand container (#EEF2FF):** batched Society Drives accent (`#312E81` container ink).
- **Success (#15803D)** for verified and completed. **Warning (#B45309) / Warning container (#FEF3C7)** with dark text for needs-attention. **Danger (#B91C1C)** for destructive actions, errors, and SOS.

Rules:
- Never use color alone to carry meaning. Pair every status color with an icon and a text label.
- Every text and background pair must meet WCAG AA (4.5:1 for normal text, 3:1 for large text and icons).
- Version 1 ships a light theme only. Dark mode is out of scope until it is specified here.
- Never hardcode a hex value in code. Use the tokens above.

## Typography

One family keeps pages light and fast: **Inter**, loaded with the framework's font loader, with a system fallback stack that includes a Devanagari-capable font so Indian-language text still renders if added later.

- Base body text is 16px (`body-md`). Never go below 16px for form inputs, which also stops phones from zooming on focus.
- Headings step up on large screens: use `h1` on phones and `h1-lg` from the `lg` breakpoint upward. Other sizes stay constant.
- Money uses the `money` style with tabular numbers so amounts line up. Show rupees as ₹ with en-IN grouping (for example ₹1,25,000).
- Keep line length between 45 and 75 characters on wide screens by capping text containers, not by shrinking type.
- Text must reflow without horizontal scrolling at 320px wide and when the user zooms to 200%. Use relative units (`rem`), never fixed pixel heights for text containers.

## Layout

Mobile first. Design every screen at 360px wide, check down to 320px, then add structure as space allows.

| Name | Min width | Typical devices | Columns | Page margin | Navigation |
|---|---|---|---|---|---|
| base | 0 | small and regular phones (320 to 430) | 4 | 16px | bottom tab bar |
| sm | 640 | large phones, foldables, landscape phones | 8 | 24px | bottom tab bar |
| md | 768 | tablets, small laptops | 8 | 32px | left rail with icons and labels |
| lg | 1024 | laptops, tablets in landscape | 12 | 32px | full sidebar |
| xl | 1440 | large desktop monitors | 12 | 48px | full sidebar |

Rules:
- Content is capped at 1200px wide centered (ops console tables may use up to 1440px). Never stretch a form across a wide screen.
- Touch targets are at least 48px tall and wide (never below 44px), with at least 8px between neighbors.
- Place the main action within thumb reach: bottom of the screen on phones, inline on wide screens.
- No horizontal scrolling at any width. Tables become stacked cards below `md`.
- Respect device cutouts and home bars with `env(safe-area-inset-*)`, use the viewport tag `width=device-width, initial-scale=1, viewport-fit=cover`, and size full-height layouts with `100dvh`, never `100vh`.
- Support portrait and landscape. Never lock orientation.
- Hover is only an enhancement. Everything works with touch and keyboard alone, and hover styles sit inside `@media (hover: hover)`.
- Honor `prefers-reduced-motion`: no non-essential animation, and keep any motion short.
- Build for slow networks: skeleton placeholders instead of spinners, lazy-loaded images with explicit width and height, responsive image sizes, no layout shift.
- Spacing comes only from the scale: 4, 8, 16, 24, 32, 48.

## Elevation & Depth

Mostly flat. Hierarchy comes from spacing and 1px borders, not heavy shadows, which are costly on low-end phones.

- Level 0: page and inline content, no shadow.
- Level 1: cards and inputs, 1px border in the border color, optional very light shadow.
- Level 2: bottom sheets, dialogs, and menus, a soft shadow plus a dimmed backdrop. Trap focus inside and close on Escape and on backdrop tap.

## Shapes

Crisp and structured. Cards use the large radius (14px). Buttons, inputs, and sheets use the medium radius (10px). Small chips and image thumbnails use the small radius (6px). Badges, the SOS button, and avatars are fully round.

## Components

Every interactive component has these states: default, hover (pointer devices only), focus, pressed, disabled, loading, and error.

- **Focus:** a visible 3px ring in the tertiary color with a 2px offset on every focusable element. Never remove the outline without replacing it.
- **Primary button:** one per screen region. Full width on phones, auto width from `md`. Loading state shows a spinner and a text label, and blocks repeat taps. Disabled uses the disabled tokens.
- **Secondary button:** surface background, ink text, 1px border.
- **Danger button:** destructive actions only (cancel job, reject). Ask for confirmation in a sheet.
- **SOS button:** always reachable on job screens, fixed bottom-right above the tab bar, 56px, with an accessible label. It opens a confirmation sheet that explains what happens next.
- **Inputs:** label above the field, never placeholder-only. Errors appear under the field with an icon and text. One column on phones. Use the right `type`, `inputmode`, and `autocomplete` (for example `tel` and `one-time-code` for OTP).
- **Dividers and outlines:** 1px lines in the border color. Cards, inputs, and the secondary button use the same color for their 1px outline.
- **Cards:** 16px padding on phones, 24px from `md`. Whole card is tappable only if it is a single action.
- **Offer card (workers):** service name, approximate distance (never an address), offered price in `money` style, a countdown, and one large Claim button. If the offer is taken, the card collapses with a clear "already taken" message instead of disappearing.
- **Job status:** a stepper that mirrors the job states, with a text label for the current state and a verified or warranty badge where relevant.
- **Money:** always show the total and, where relevant, what the worker receives. Never show a different number than the server returned.
- **Navigation:** 4-item bottom tab bar (`Jobs`, `Drives`, `Messages`, `Profile`) below `md` with Home linked on the top-left `Giggs` wordmark, 76px left rail at `md`, 240px sidebar from `lg`. The active item uses the primary/tertiary color plus a visible indicator, not color alone.
- **Sheets and dialogs:** bottom sheet on phones, centered dialog from `md`.
- **Tables (ops):** real tables from `md`, stacked labeled cards below `md`. Never hide columns without offering the data another way.
- **Empty, loading, and error states** are designed for every screen. Errors say what happened and what to do next.

## Do's and Don'ts

Do:
- Use only tokens from this file. If a token is missing, stop and ask, or propose adding it here and run the linter.
- Test every screen at 320, 360, 390, 768, 1024, and 1440 pixels wide, in portrait and landscape.
- Keep the main action obvious and single.
- Pair status color with an icon and text.
- Keep money legible and consistent.

Don't:
- Hardcode colors, font sizes, radii, or spacing in components.
- Use placeholder text as a label.
- Hide meaning in color or hover alone.
- Use `100vh`, fixed widths, or horizontal scrolling for page content.
- Show a worker the customer's address, phone, or photos before they hold the job.
- Use more than one accent color for interaction.
