---
description: Build one task from docs/TASKS.md with plan, tests first, and verified output.
---

# /new-feature

1. Ask for the task id from `docs/TASKS.md` if it was not given. Read that task and the docs `AGENTS.md` points to for it.
2. Write a plan artifact: task id, docs read, files to change, tests to add, anything unclear. Stop and ask about anything unclear.
3. Write the failing tests for the task's acceptance criteria first.
4. Implement the smallest change that makes them pass. Use the matching skill (`add-migration`, `write-rls-policy`, `add-api-route`) when one applies.
5. Run `npm run check` and the relevant `npm run db:test` or `npm run e2e`. Paste the real output.
6. Update the affected docs if behavior changed.
7. Summarize: what changed, tests added, provisional defaults used, open questions hit.
