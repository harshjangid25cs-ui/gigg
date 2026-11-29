# Kickoff prompt for Antigravity

Open the repo in Antigravity and paste everything inside the block below as your first message. Use a fresh chat.

```text
You are building Giggs, a home-services marketplace web app. Work under the rules in this repo.

Before doing anything:
1. Read AGENTS.md, DESIGN.md, docs/PRD.md, docs/DECISIONS.md, docs/TASKS.md, and every file in .agents/rules/.
2. Check docs/schema.dbml. If it starts with the PLACEHOLDER line, stop and tell me.
3. Run `npx @google/design.md lint DESIGN.md`. It must report 0 errors.

Your job right now is task T00 only. Do not start T01.
- T00 needs decision O-13 (query layer and driver mode) from docs/DECISIONS.md. Ask me that one question now and wait for my answer before writing code.
- After I answer, write a plan artifact: docs read, files you will create, tests you will add. Wait for me to approve it.

Then build T00:
- Next.js App Router, TypeScript strict, and Tailwind CSS using the theme exported from DESIGN.md (`npx @google/design.md export --format tailwind DESIGN.md`). Add scripts: check, db:reset, db:test, db:types, e2e, design:lint, design:tokens.
- One shared config module for business constants, plus env validation with zod.
- A responsive app shell built only from DESIGN.md tokens: bottom tab bar below 768px, left rail from 768px, full sidebar from 1024px; the 4, 8, and 12 column layouts from DESIGN.md; safe-area insets; 100dvh instead of 100vh; 48px touch targets; a visible focus ring; reduced-motion support.
- A temporary /styleguide page that shows every component in DESIGN.md in all its states.
- Playwright tests at widths 320, 360, 390, 768, 1024, and 1440 (and landscape for phones): no horizontal scroll, navigation switches at the right breakpoints, every interactive element is at least 44px, the focus ring is visible, and there are no console errors.
- Docker Postgres + PostGIS for the local `db:reset`.

Rules for this session:
- Use only tokens from DESIGN.md. No hardcoded colors, font sizes, radii, or spacing.
- Do not invent anything that is not in the docs. Ask me instead.
- Add no dependency beyond what T00 needs without asking.
- Show real output for `npm run check`, `npm run e2e`, and `npm run design:lint` before you say anything is done.

When T00's "done when" in docs/TASKS.md is met, stop and report: what changed, the test output, provisional defaults you used, and open questions. Wait for me before starting T01.
```

After T00, start each next task in a new chat with:

```text
Run /new-feature for task T01. Read AGENTS.md first. Stop and ask if anything in docs/DECISIONS.md is open for this task.
```
