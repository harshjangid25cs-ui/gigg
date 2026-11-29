# Setup (delete after use)

1. Copy everything in this folder into the root of the Giggs repo (keep the `.agents/` folder name).
2. Replace `docs/schema.dbml` with your schema v3 DBML. Then edit its notes: `users.id` is no longer a Supabase auth id (type depends on the auth provider), and every "Supabase Storage" note should say "R2 object key". Remove the `app_metadata` role note; the role comes from the verified session.
3. In `AGENTS.md`, fill in the pinned versions line.
4. Create the R2 bucket (private), an API token scoped to that bucket, and the CORS rule from `docs/ARCHITECTURE.md`. Put credentials only in server environment variables.
5. Create a Neon project, enable PostGIS, and keep a separate branch for staging. Runtime uses `giggs_app`; migrations use `giggs_owner`.
6. Answer the open items in `docs/DECISIONS.md` that block your next task (O-13 for T00, O-03 for T02, O-01 for T12).
7. In Antigravity, open Customizations and check each file in Rules shows as always active. Run `/new-feature` and `/pre-merge-check` once to confirm the workflows appear.
8. `DESIGN.md` sits at the repo root. Run `npx @google/design.md lint DESIGN.md`; expect 0 errors and 0 warnings.
9. Open `docs/KICKOFF_PROMPT.md`, paste its prompt block into a fresh Antigravity chat, and answer the one question it asks (O-13).
10. Start with T00 in `docs/TASKS.md`.

## Optional: studying other apps with REA
1. Add the apps you are allowed to study to `docs/reference/TARGETS.md` (own app, open source with its license, terms that permit it, or written permission).
2. Install REA only in the tool you use for investigation, from a folder outside this repo: `npx rea-agents setup --client antigravity --dry-run`, review, then rerun without `--dry-run`, then restart the tool. Do the same with `--client cursor` if that is your investigation tool.
3. Keep raw REA output outside the repo (for example `../giggs-research/`).
4. Use `/port-feature`: Session A investigates and writes a note; Session B, in a new chat, implements from the note.
5. If you use Cursor: it reads `AGENTS.md`, but check that the rules in `.agents/rules` actually load. If they do not, copy them into `.cursor/rules`.
