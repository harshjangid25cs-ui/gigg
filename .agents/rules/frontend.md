# Frontend rules

- Read `DESIGN.md` before any UI work. Use only its tokens (colors, type, radii, spacing). Never hardcode a color, font size, radius, or spacing value. If a token is missing, stop and ask, or propose adding it to `DESIGN.md` and run `npm run design:lint`.
- Mobile first. Build at 360px, verify down to 320px, then add structure at the breakpoints in `DESIGN.md` (640, 768, 1024, 1440). Navigation: bottom tab bar below 768, left rail from 768, sidebar from 1024.
- No horizontal scroll at any width. Tables become stacked cards below 768. Use `100dvh`, never `100vh`. Respect `env(safe-area-inset-*)`. Never lock orientation.
- Touch targets are at least 48px (never below 44px) with 8px between them. Hover is an enhancement only. Focus is always visible. Honor `prefers-reduced-motion`.
- Slow networks and cheap phones: skeleton placeholders, lazy images with explicit dimensions, no layout shift, no heavy animation.
- Every screen is checked by Playwright at 320, 360, 390, 768, 1024, and 1440 widths.
- Server Components by default. Client Components only for interaction and polling.
- Data changes go through the endpoints in `docs/API_CONTRACTS.md`. The client never talks to the database or to R2 except with a presigned URL the server issued.
- Use types from `types/database.ts`. Validate all forms and request bodies with zod.
- No realtime service in v1. Poll `GET /me/offers` (workers) and `GET /jobs/{id}` (customers) every `POLL_INTERVAL_MS` (default 3000) while the screen is open and visible. Pause when hidden. Stop on a terminal status.
- Every screen has loading, empty, and error states. Errors say what happened and what to do next.
- Show money as rupees with `en-IN` formatting through one shared helper that converts from paise, using the `money` text style.
- Business constants (radius, wave timing, windows, poll interval) come from the shared config module, never inline.
- Do not show a worker the customer's address, phone, or photos before claim.
