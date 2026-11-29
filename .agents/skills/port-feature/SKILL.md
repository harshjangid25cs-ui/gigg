---
name: port-feature
description: Use when the owner wants a feature from another app studied and rebuilt in Giggs. Runs a two-session routine: investigate into a behavior note, then implement from the note.
---

# Port a feature (two sessions)

Follow `.agents/rules/reference-research.md` throughout.

## Session A: investigate (REA allowed here)
1. Ask for the target, the feature in one sentence, and why Giggs needs it. If anything is missing, ask one question.
2. Check `docs/PRD.md`. If the feature is a non-goal or out of v1 scope, stop and say so.
3. Check `docs/reference/TARGETS.md`. The target must be listed with a permission basis. If not, stop and ask the owner to add it.
4. Choose the cheapest method that can answer the question: public docs and normal observed behavior, then static analysis, then (only with the owner's approval, on an isolated machine) runtime analysis.
5. Investigate one narrow question. Keep raw output outside the repo.
6. Write `docs/reference/<feature>.md` from `docs/reference/_TEMPLATE.md`. No code. List every unknown.
7. Fill the "Giggs mapping" section: which docs, tables, endpoints, and state transitions would change, any conflict with existing docs, and open questions for the owner. Do not edit `docs/schema.dbml`, migrations, or other docs; only propose.
8. Stop. Tell the owner to review the note, answer the open questions, add a task to `docs/TASKS.md`, and start a new session for implementation.

## Session B: implement (REA not needed)
1. The owner provides a task id from `docs/TASKS.md` whose acceptance criteria come from the note, with open questions already answered in `docs/DECISIONS.md`.
2. Run the `/new-feature` workflow. Read only the note and the Giggs docs. Do not open the target or any REA output.
3. Write tests from the behaviors in the note, then implement original code under the hard rules in `AGENTS.md`.
4. Add "Implemented in <task id> on <date>" to the note's Status line.

Done when: the note exists, no target code or assets are in the repo, and the task's tests pass with real output shown.
