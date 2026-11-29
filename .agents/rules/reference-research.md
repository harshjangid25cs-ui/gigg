# Reference research rules (REA and reverse engineering)

- Study only targets listed in `docs/reference/TARGETS.md` with a permission basis (own app, open source with its license noted, terms that permit it, or written permission). If a target is not listed, stop and ask. Never add a row yourself; only the owner edits that file.
- Never investigate or imitate how a third party bypasses or implements licensing, DRM, authentication, rate limits, or security controls. Do not study a payment provider's proprietary internals to replicate them. Giggs payments follow `docs/MONEY_FLOW.md` and the chosen provider's public documentation.
- If you meet a credential, key, token, or personal data inside a target, stop. Do not use it, copy it, or write it down. Tell the owner.
- The output of an investigation is a behavior note in `docs/reference/<feature>.md` using `docs/reference/_TEMPLATE.md`. Describe behavior in plain words: inputs, outputs, states, edge cases, limits, unknowns, and evidence references (tool, target version, location). No decompiled code, disassembly, minified source, copied strings, copied UI text, or assets in notes or in Giggs code.
- Investigation and implementation never happen in the same session. After the note is written, stop. Implementation starts in a new session and reads only the note and Giggs docs, not the target and not REA output.
- Raw REA output (evidence bundles, snapshots, captures) stays outside the repo (for example `../giggs-research/`) and is never committed.
- Unknown stays unknown. Write it under Unknowns and ask the owner how Giggs should behave. Do not fill gaps with guesses.
- A reference note never overrides `docs/`. If a note conflicts with `STATE_MACHINE.md`, `MONEY_FLOW.md`, `SECURITY.md`, or `DECISIONS.md`, the Giggs docs win. Propose the doc change and wait.
- Keep it cheap: one feature and one narrow question per session. Start with public documentation and normal use, then static analysis, and only then anything heavier (runtime analysis needs the owner's approval and an isolated machine). Stop when the question is answered.
