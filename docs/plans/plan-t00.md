# Plan T00: Repository Scaffolding, Tooling, Tokens & Responsive Shell

**Task ID:** `T00`  
**Done when:** `npm run check`, `npm run design:lint` (0 errors), and `npm run e2e` pass on a clean clone; Playwright at 320, 360, 390, 768, 1024, 1440 shows no horizontal scroll, navigation switches at 768 and 1024, interactive elements are at least 44px, focus ring visible; `npm run db:reset` starts an empty database.

---

## 1. Docs Read & Source of Truth

The following project specification files and rules were thoroughly reviewed:
- `AGENTS.md` (Stack, commands, sources of truth, hard rules, working agreements)
- `DESIGN.md` (Tokens for colors, typography, spacing, radii, components, layout breakpoints, elevation, do's & don'ts)
- `docs/PRD.md` (Product scope, user roles, direct dispatch vs society drives, pilot metrics)
- `docs/DECISIONS.md` (Decisions D-01 to D-04, provisional defaults P-01 to P-23, open items O-01 to O-15)
- `docs/TASKS.md` (Roadmap from T00 through T20)
- `.agents/rules/00-no-guessing.md` (Strict prohibition on inventing columns, enums, endpoints, env vars, config values)
- `.agents/rules/database.md` (Neon Postgres, PostGIS, atomic operations, connection roles)
- `.agents/rules/frontend.md` (Mobile-first layout, 320-1440 verification, touch targets >= 44px, token usage)
- `.agents/rules/money.md` (Server-side integer paise, idempotency, split formulas)
- `.agents/rules/reference-research.md` (Target boundaries and clean-room implementation)
- `.agents/rules/security.md` (Actor scoping, RLS, role isolation, sensitive data hygiene)
- `.agents/rules/storage.md` (Private R2 bucket, presigned URLs, HEAD verification)
- `docs/schema.dbml` (Schema structure and database constraints)
- `docs/API_CONTRACTS.md` (Endpoint request/response contracts)
- `SETUP.md` & `docs/KICKOFF_PROMPT.md` (Environment setup and kickoff steps)

---

## 2. Confirmation of Required Lines & Fixes

1. **`users.id` note in `docs/schema.dbml`:**
   - Line 131: `id uuid [pk, note: 'References auth provider user id (type pending O-03). Role comes from verified session.']`
   - *Status:* Confirmed present.
2. **R2 object-key notes in `docs/schema.dbml`:**
   - Line 293: `before_photo_path text [note: 'Private R2 object key; served via presigned URL']`
   - Line 294: `after_photo_path text [note: 'Private R2 object key; served via presigned URL']`
   - Line 338: `attachment_path text [note: 'Private R2 object key']`
   - Line 352: `photo_path text [note: 'Private R2 object key showing needed parts/issue']`
   - Line 481: `claim_photo_path text [note: 'Private R2 object key; served via presigned URL']`
   - Line 494: `evidence_paths jsonb [note: 'Array of private R2 object keys']`
   - *Status:* Confirmed present.
3. **`D-04` with `O-13` removed from Open in `docs/DECISIONS.md`:**
   - Line 9: `D-04 Query layer and driver: Kysely on the standard pg Pool (the same driver locally and on Neon)...`
   - `O-13` removed from `## Open (no default): stop and ask`.
   - *Status:* Confirmed present.
4. **`attachment_key` mapping in `docs/API_CONTRACTS.md`:**
   - Line 51: `The request field attachment_key maps to the column job_messages.attachment_path.`
   - *Status:* Confirmed present.
5. **Addition of `O-15` in `docs/DECISIONS.md`:**
   - Added to `## Open (no default): stop and ask` as line 50:
     `- O-15 Create a dev branch in Neon and point .neon at it before T01. Never run migrations against production.`
   - *Status:* Fixed and confirmed.

---

## 3. Workspace Inspection & Fresh `package.json`

- **`.neon`**: Exists with `{ "orgId": "org-wandering-feather-55655127", "projectId": "young-bread-90484352", "branch": "production" }`. Per instructions, `.neon` is **untouched**.
- **`neon.ts`**: Exists. `@neon/config` is kept only as a devDependency.
- **`package.json`**: Existing file contained forbidden packages (`mongoose`, `drizzle-orm`, `drizzle-kit`, `@neondatabase/serverless`, `@neon/env`). A clean `package.json` has been created for T00 omitting all forbidden packages and retaining `@neon/config` in `devDependencies`.

---

## 4. Planned Decisions for T00

### 4.1 Node & Tooling Configuration
- **Node Engine:** `"engines": { "node": ">=20.9.0" }` in `package.json`.
- **Node Version File:** `.nvmrc` containing `26.13.1`.
- **Cross-Platform Runners (Windows Compatible):** All custom scripts run via Node.js (`.mjs` runners under `scripts/`) using cross-platform modules (`child_process`, `fs`, `path`). No bash/sh dependencies.
- **`design:lint`:** `node ./node_modules/@google/design.md/dist/index.js lint DESIGN.md`. Note: The file at `./node_modules/@google/design.md/dist/index.js` exists only after `npm install` is executed, and will be confirmed immediately post-install before running `design:lint`.
- **`design:tokens`:** `node ./scripts/generate-tokens.mjs` which reads `DESIGN.md` and outputs CSS custom properties into `app/tokens.css`.
- **Stubbed DB Scripts:**
  - `npm run db:test`: `node -e "console.error('not available until T01'); process.exit(1)"` (prints "not available until T01" and exits non-zero).
  - `npm run db:types`: `node -e "console.error('not available until T01'); process.exit(1)"` (prints "not available until T01" and exits non-zero).

### 4.2 Local Database & Docker Compose
- **File:** `docker-compose.yml`
- **Project Name:** `giggs`
- **Image:** Pinned image tag matching Neon Postgres major version:
  - If Postgres 16: `postgis/postgis:16-3.4` (or `16-3.5`)
  - If Postgres 17: `postgis/postgis:17-3.5`
  - If Postgres 15: `postgis/postgis:15-3.4`
- **Port Mapping:** Host port `5433` mapped to container port `5432` (`5433:5432`) to prevent collisions with any existing local Postgres service on 5432.
- **Healthcheck:**
  ```yaml
  healthcheck:
    test: ["CMD-SHELL", "pg_isready -U postgres -d giggs_dev"]
    interval: 2s
    timeout: 3s
    retries: 30
  ```
- **`npm run db:reset`:** Node runner `scripts/db-reset.mjs` that runs `docker compose down -v`, `docker compose up -d`, and polls the container healthcheck until status is `healthy` before exiting with code 0.
- **Connection Strings:** Placeholders in `.env.example` using port `5433`:
  - `DATABASE_URL="postgres://giggs_app:password@localhost:5433/giggs_dev"`
  - `MIGRATION_DATABASE_URL="postgres://giggs_owner:password@localhost:5433/giggs_dev"`

### 4.3 Environment Validation & Git Setup
- **`lib/env.ts`:** Uses `zod` to validate strictly:
  - `DATABASE_URL`: `z.string().url()`
  - `MIGRATION_DATABASE_URL`: `z.string().url()`
  - Fails with informative error message on server startup if missing or invalid.
- **`.env.example`:** Documenting `DATABASE_URL` and `MIGRATION_DATABASE_URL` with port 5433.
- **`.gitignore`:** Extend/create with:
  ```
  node_modules/
  .next/
  dist/
  coverage/
  test-results/
  playwright-report/
  .env*
  !.env.example
  ```

### 4.4 Tailwind CSS v4 CSS-First & Token Generation
- **Tailwind v4 Configuration:** Uses `@tailwindcss/postcss` and pure CSS configuration via `@theme` / CSS custom properties in `app/globals.css`.
- **Token Generation Script (`scripts/generate-tokens.mjs`):**
  - Reads `DESIGN.md` (YAML frontmatter + token sections).
  - Emits `app/tokens.css` with CSS custom properties matching all colors, typography, rounded, and spacing tokens (e.g. `--color-primary`, `--color-tertiary`, `--font-h1`, `--radius-md`, `--spacing-md`, etc.).
  - `app/tokens.css` is committed.
- **`npm run check` Pipeline (`scripts/check.mjs`):**
  1. Regenerates `app/tokens.css` in memory and verifies it does not differ from the committed file (fails if diff detected).
  2. Runs `npm run design:lint`.
  3. Runs `tsc --noEmit`.
  4. Runs `eslint`.
  5. Runs `vitest run`.

### 4.5 Responsive App Shell & Components
- **Font:** Inter loaded via `next/font/google` with fallback font stack supporting Devanagari.
- **Navigation Shell (`components/shell/AppShell.tsx`):**
  - Mobile (<768px): Bottom tab bar with icons and text labels (max 5 items, touch target >= 48px).
  - Tablet (`md`, 768px-1023px): Left rail with compact icons and labels.
  - Desktop (`lg`, >=1024px): Full left sidebar with expanded navigation.
- **Navigation Config:** Shared list in `lib/config.ts` containing max five items (`Home`, `Bookings`, `Drives`, `Profile`, `Support`).
- **Icons:** Inline SVG components using `currentColor` for scalable, crisp rendering across all themes and states.
- **Viewport & Insets:** Uses `100dvh` for full-height views and applies `env(safe-area-inset-*)` padding.
- **Touch & Accessibility:** Touch targets >= 48px (never below 44px) with >= 8px separation; 3px focus ring in tertiary color (`#C2410C`) with 2px offset; reduced motion support via CSS media query.
- **`/styleguide` Page (`app/styleguide/page.tsx`):**
  - Showcases every component in `DESIGN.md`:
    - Buttons: Primary, Primary-Hover, Primary-Disabled, Secondary, Danger, SOS button.
    - Badges: `badge-success`, `badge-verified`, `badge-warning`, `badge-danger`.
    - Cards: Default card, card muted text, offer card mockup.
    - Typography & Price Tag: All heading levels (`h1`, `h1-lg`, `h2`, `h3`), body styles, and `price-tag` using tabular numbers.
    - Inputs & Divider: Text/tel input with label and helper/error states, 1px divider.
  - Zero hardcoded colors, sizes, radii, or spacing; all styled exclusively with `DESIGN.md` tokens.

### 4.6 Playwright E2E Test Suite (`e2e/shell.spec.ts`)
- **Tested Viewports:**
  - `320x568` (Small phone)
  - `360x640` (Standard Android)
  - `390x844` (Modern iPhone)
  - `768x1024` (Tablet portrait)
  - `1024x768` (Tablet landscape / small laptop)
  - `1440x900` (Desktop)
  - Phone landscape (e.g. `844x390`)
- **Assertions:**
  1. No horizontal scroll at any tested viewport (`document.documentElement.scrollWidth <= window.innerWidth`).
  2. Navigation transitions at exact breakpoints: bottom tab bar visible below 768px, left rail visible at 768px-1023px, full sidebar visible at >=1024px.
  3. Interactive elements have bounding box >= 44px in both dimensions.
  4. Focus ring (outline) is rendered with the expected 3px width and tertiary accent color upon keyboard focus.
  5. Console error listener attaches to page and asserts 0 browser console errors during navigation and interaction.

---

## 5. Files to Create / Modify

| File | Status | Description |
|---|---|---|
| `package.json` | Updated | Clean dependencies, scripts, engines |
| `.nvmrc` | Create | Pin Node `26.13.1` |
| `.gitignore` | Create/Extend | Standard ignores including `.env*`, `!.env.example` |
| `.env.example` | Create | Template for `DATABASE_URL` and `MIGRATION_DATABASE_URL` on port 5433 |
| `docker-compose.yml` | Create | Pinned PostGIS container on host port 5433 with healthcheck |
| `lib/env.ts` | Create | Strict Zod validation for runtime & migration DB URLs |
| `lib/config.ts` | Create | Navigation items (max 5) and core UI layout constants |
| `scripts/generate-tokens.mjs` | Create | Token generator extracting `DESIGN.md` tokens to `app/tokens.css` |
| `scripts/check.mjs` | Create | Cross-platform runner verifying tokens, lint, tsc, eslint, vitest |
| `scripts/db-reset.mjs` | Create | Cross-platform runner managing Docker down/up and health polling |
| `app/tokens.css` | Create | Generated and committed CSS design tokens |
| `app/globals.css` | Create | Base Tailwind v4 stylesheet importing `tokens.css` |
| `app/layout.tsx` | Create | Next.js root layout with Inter font and viewport meta |
| `app/page.tsx` | Create | Landing redirect or default shell view |
| `app/styleguide/page.tsx` | Create | Interactive showcase of all DESIGN.md components & states |
| `components/shell/AppShell.tsx` | Create | Responsive 3-tier navigation container |
| `components/shell/NavItems.tsx` | Create | Navigation links with active status and indicators |
| `components/shell/Icons.tsx` | Create | Inline SVG icons using `currentColor` |
| `components/ui/*` | Create | Primitives (Button, Badge, Card, InputField, Divider) |
| `vitest.config.ts` | Create | Vitest configuration for unit tests |
| `tests/unit/tokens.test.ts` | Create | Unit test validating token generation and env validation |
| `playwright.config.ts` | Create | Playwright multi-viewport config |
| `e2e/shell.spec.ts` | Create | Viewport, scroll, touch target, navigation, focus ring tests |

---

## 6. Execution Order After Approval

1. **Install Dependencies:** Run `npm install` outside sandbox if network is needed; verify `./node_modules/@google/design.md/dist/index.js` exists; run and report `npm ls --depth=0`.
2. **Environment & Docker:** Create `.nvmrc`, `.env.example`, `lib/env.ts`, `docker-compose.yml`, and `scripts/db-reset.mjs`. Run `npm run db:reset` to verify healthy Docker startup.
3. **Tokens & Build Tooling:** Create `scripts/generate-tokens.mjs`, generate `app/tokens.css`, configure Tailwind v4. Run `npm run design:lint`.
4. **UI Shell & Styleguide:** Build `components/shell/AppShell.tsx`, `components/ui/*`, `app/layout.tsx`, and `app/styleguide/page.tsx`.
5. **Testing Suite:** Add Vitest unit tests and Playwright E2E tests (`e2e/shell.spec.ts`).
6. **Verification:** Run `npm run check` and `npm run e2e`, and show full passing outputs.
