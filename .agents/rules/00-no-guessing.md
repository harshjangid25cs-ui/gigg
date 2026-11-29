# No guessing

- Before coding, write a plan: the task id, the docs you read, the files you will change, the tests you will add.
- If a table, column, status, endpoint, env var, config value, or business rule is not in `docs/`, `db/migrations/`, or `types/database.ts`, do not invent it. Ask one specific question and stop.
- Items in `docs/DECISIONS.md` under "Open (no default)" are not yours to decide. Stop and ask.
- Provisional defaults in `docs/DECISIONS.md` are binding until the owner changes them. If you use one, say so in your summary.
- For any library API, check the installed version (type definitions in `node_modules` or the official docs). Do not rely on memory.
- If two sources conflict, report both and stop.
- Never edit a test to make it pass. If a test looks wrong, say why and ask.
- Make the smallest change that meets the acceptance criteria. No drive-by refactors, no extra features.
- Never claim a command passed unless you ran it and can show its output. If you could not run it, say so plainly.
- If `docs/schema.dbml` starts with the PLACEHOLDER line, stop and tell the owner.
