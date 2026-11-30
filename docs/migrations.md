# Migration notes

Operator-facing notes for changes that affect an existing install's on-disk
state. Newest first.

## 2026-11 — instance artifacts moved out of the work tree

Instance-generated output no longer lands inside the clone
(`docs/evidence/`, `out/`, a managed block spliced into
`.github/copilot-instructions.md`). After updating:

- **Evidence** — the weekly soak harness and the e2e smoke script now write to
  `~/.scns/evidence/soak/` and `~/.scns/evidence/e2e/` (`SCNS_HOME` relocates
  the base directory, same as the rest of the data tree). Existing untracked
  files under `docs/evidence/` or `out/` in your clone are yours: move them
  into `~/.scns/evidence/` if you want to keep them, or delete them. Both old
  paths are now gitignored as a backstop, so leftovers can never be committed
  by an agent sweep.
- **Learned guardrails** — the negative-memory block now lives in
  `.github/instructions/scns-learned.instructions.md`, which is intentionally
  untracked (Copilot auto-loads `.github/instructions/*.instructions.md`, so
  agents still see the rules). The next application pass re-projects your
  rules from the vault into the new file and strips the old block from
  `.github/copilot-instructions.md` — only once the new file holds the rules,
  so nothing is lost mid-migration. Two practical notes:
  - If `git pull` refuses because `.github/copilot-instructions.md` has local
    changes (the old applicator's steady state left it dirty), run
    `git checkout -- .github/copilot-instructions.md` first — that file is a
    projection; the rules live in the vault and are re-projected after update.
  - If your clone afterwards shows `.github/copilot-instructions.md` as
    deleted or modified, that is the one-time cleanup; commit it on your
    install's branch.
- **Nothing else moved.** Weekly reviews, triage, snapshots, telemetry and the
  vault were already under `~/.scns` and are unaffected.
