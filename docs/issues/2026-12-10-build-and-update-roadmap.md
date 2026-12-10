# Depo build-and-update roadmap (from the TeamTasks run, 2026-12-10)

**Source run:** `tsk_01a25b02fa1bcc9b05fe534e1a8c` (TeamTasks), dashboard follow-up after the
step-budget fix `0c5e111`. The team reported "finished all 10 tasks / Depo ran the app", but the
readiness report was **Not ready**: 38 code-check errors, 4 high security findings (scan 50/100 F),
tests passed but files changed after the last run, 1 serious accessibility issue, lockfile risky.

**This is a backlog for another Claude Code instance.** Read-only diagnosis here — no Depo code was
changed. Work top-down; P0 is the one that makes the rest visible. Each task: problem (with
evidence), files/functions, proposed change, acceptance + tests. Keep changes covered by tests that
pass with scripted models (see CLAUDE.md working rules); never claim a real-model result unseen.

> **Status (2026-12-10):** commit `5056fb3` ("Small-model guards from item 0") covers the CLAUDE.md
> "item 0" list (append-first, self-imports, stray files, repeated fix steps) and **partly T6**
> (`refuseStrayFile` refuses a stray write — but the pasted-code *rescue* path may bypass it, so
> **T5/T12** still stand). **Still open:** the whole of **P0 (T1–T4)** — run tsc + the security scan
> *inside* the fix loop and don't finish while readiness is red — plus **T7, T8, T9, T10**. **Do P0
> next:** it is the difference between "looks done but ships 38 type errors / 4 security findings"
> and "actually works".

---

## P0 — Don't finish while readiness is red; loop fix + re-check, then report honestly

### T1. The fix loop must run the project's own typecheck and feed failures back
**Problem:** `tsc` ran only in the passive readiness report *after* the team declared done
(event 23:18:57 `Diagnostics (tsc (be), tsc (fe)): 38 errors`). The build/fix loop never ran it, so
38 type errors shipped to review. The in-loop compile check (`tools/syntax.ts`, `keepsCompiling`)
uses `Bun.Transpiler` per file, which does **not** do cross-file module resolution, so it misses
TS2307 "cannot find module" and TS2339 matcher errors entirely.
**Evidence:** 38 errors incl. `fe/app/dashboard/layout.tsx` TS2307 `Cannot find module
'../components/Sidebar'` (wrong relative depth), `fe/api/client.ts` TS2307 `openapi-fetch` (dep not
installed), 20+ `toBeInTheDocument` TS2339 (jest-dom types not set up).
**Files/functions:** `agent/finish.ts` (`runUntilWorking`, `fixAfterTeam`, `FixRounds`,
`problemKey`), `diagnostics` runner + `diagnostics_latest`, `readiness` (`readiness.run`,
`codeChecksAtReview`, `settled`).
**Change:** make the finish line run the project's real typecheck (the `typecheck` script / `tsc`)
as part of the check→fix→re-check loop, not just at readiness. Convert each diagnostic to a fix-round
problem (file:line + message), capped by the existing `FixRounds`/`problemKey` logic.
**Acceptance/tests:** a scripted project with a tsc error drives at least one fix round and the error
is gone before "done"; a project that cannot be fixed in the cap is reported honestly as not-ready,
not done.

### T2. Readiness gates the finish, it does not just describe it
**Problem:** readiness is a report, not a gate. The task went to `review` with `outcome:"not_ready"`,
`failures:2, warnings:4`. Depo's principle is "keep fixing until it works"; here it stopped at red.
**Files/functions:** `agent/finish.ts`, `readiness.run`, team runner end-of-run, `tasks.ts` status.
**Change:** when readiness is red (code errors, failing tests, high/critical security), the finish
line keeps looping (bounded by rounds/time) and only then ends — as `blocked`/`needs review` with the
exact remaining items, never a silent "done". Add a visible "Depo stopped fixing after N rounds;
these remain" summary with a Retry.
**Acceptance/tests:** red readiness → more fix rounds fire; after the cap the task ends non-"done"
with the remaining items listed; green readiness → ends clean.

### T3. Re-run tests after the last change (no "stale pass")
**Problem:** readiness said "Tests passed, but files changed after the last run" (and UX/page check
were stale too). Tests (8 pass, 3 pass) ran, then later edits landed, so the green was stale.
**Files/functions:** `agent/finish.ts` `editedSinceTest` logic (already exists in `loop.ts`), the
finish-line test runner, readiness `tests:stale`.
**Change:** the finish line must end with a test + page-check pass on the *final* tree; if anything
changed after the last run, re-run before declaring done.
**Acceptance/tests:** an edit after the last test run forces a re-run before finishing.

### T4. Security findings feed the fix loop
**Problem:** the copy scan was 50/100 (F), 4 high + 1 medium (Semgrep/Gitleaks/OSV/Trivy/Bandit), and
the task still finished. High/critical findings were never fixed.
**Files/functions:** `security/service.ts`, `security/scanners.ts`, `agent/finish.ts`.
**Change:** run `security_scan` in the finish loop; high/critical findings become fix-round problems
for the security agent; re-scan to confirm before done (bounded).
**Acceptance/tests:** a seeded high finding drives a fix round and a clean re-scan; unfixable → honest
not-ready.

---

## P1 — Build correctness (why the 38 errors happened)

### T5. Resolve a bare-filename code-rescue to the right directory (from image-followup-stall T-B1)
**Problem:** rescued pasted code was written to the project **root** (`LineChart.tsx`,
`DonutChart.tsx`, `GaugeChart.tsx`, `DataTable.tsx`, `Field.tsx`, `dashboard.test.tsx`) while the
correct copies are in `fe/components/`.
**Files/functions:** `agent/codedump.ts` (`blockLabel`, `saveNewFiles`), `agent/blocks.ts`
(`changeForExisting`, `pathIn`).
**Change:** a label with no `/` resolves to an existing same-name sibling, else the project's obvious
dir for that file type (`.tsx` → `fe/components/` when present).
**Acceptance/tests:** a bare `LineChart.tsx` block in a project with `fe/components/` writes there,
not root.

### T6. Refuse/relocate stray component files at the repo root (from stall T-B2)
**Files/functions:** `agent/request-check.ts` (`misplacedFiles`, `refuseWrongPlace`), `tools/index.ts`
`write_file`.
**Change:** in an `fe/`+`be/` project, a bare root-level `*.tsx`/`*.ts` component is relocated or
refused with a message to use `fe/...`.
**Acceptance/tests:** writing a root-level component is relocated/refused; legitimate root files
(config) are untouched.

### T7. A requested page must be reachable, not just present (from stall T-A)
**Problem:** `fe/app/dashboard/page.tsx` exists but nothing links/redirects to it; only its own files
mention "dashboard". After login the user never reaches it.
**Files/functions:** `agent/request-check.ts` (`requestedParts`, page-exists check, `checkDone`).
**Change:** when the request names a page and the app has auth, also require a link/redirect to it
(`router.push`/`redirect`/`<Link href>`); else push back a "built but unreachable" fix step.
**Acceptance/tests:** a built-but-unlinked page returns the problem; once linked it passes.

### T8. Validate relative import depth / prefer the path alias
**Problem:** `fe/app/dashboard/layout.tsx` used `../components/Sidebar` (resolves to
`fe/app/components`, missing) — should be `@/components/Sidebar` or `../../components`. 4 TS2307s.
**Files/functions:** `tools/syntax.ts`/`keepsCompiling`, a new import-resolution check, or T1's tsc.
**Change:** after a write, resolve the file's relative imports; an unresolved local import is a
problem with the correct suggestion (prefer the project's `@/` alias from tsconfig paths).
**Acceptance/tests:** a wrong-depth import is caught and the alias/depth suggested.

### T9. Catch imports of packages not in package.json (new files too)
**Problem:** `fe/api/client.ts` imported `openapi-fetch`, which is not installed → TS2307. The
`unknownPackages` guard did not stop it (new file, or not checked).
**Files/functions:** `tools/index.ts` `unknownPackages`.
**Change:** apply the package-exists check to newly created files as well; either add the dep (if the
request implies it) or refuse with "add it to package.json first / use the installed client".
**Acceptance/tests:** a new file importing an uninstalled package is flagged.

### T10. Test scaffolding: jest-dom matchers must be set up before tests use them
**Problem:** 20+ `toBeInTheDocument` TS2339 across `__tests__` and `__mocks__` — tests used
`@testing-library/jest-dom` matchers with no type/setup import, and `bun test` didn't typecheck them,
so they "passed" while tsc failed.
**Files/functions:** the testing agent's playbook/scaffold, blueprint test setup, `agent/finish.ts`.
**Change:** when the testing agent writes jsdom/RTL tests, ensure the jest-dom setup + types exist
(setup file, `tsconfig`/`bunfig` types, import), or steer it to matchers the runner supports.
**Acceptance/tests:** generated RTL tests typecheck; the setup is created if missing.

### T11. `bun test` green must not mask tsc red
**Problem:** tests reported pass while 38 type errors existed; the two signals disagreed and only the
green one gated the team's "done".
**Files/functions:** finish line, readiness aggregation.
**Change:** treat typecheck as a first-class gate alongside tests (ties into T1).
**Acceptance/tests:** a project with passing tests but failing tsc is not "done".

### T12. De-duplicate salvaged files (don't leave root + fe copies)
**Problem:** six components exist in both root and `fe/components/`.
**Files/functions:** `agent/codedump.ts` `saveNewFiles`.
**Change:** if a rescue would duplicate an existing same-name file, update/skip rather than create a
second copy elsewhere.
**Acceptance/tests:** a rescue of a file that already exists does not create a duplicate at root.

---

## P2 — Quality gates in the loop

### T13. Accessibility findings feed the loop
**Problem:** page check found 1 serious a11y issue (`aria-hidden-focus`) and the task still finished.
**Files/functions:** page check (`check_page`/axe), `pageUxScore`, `agent/finish.ts`.
**Change:** serious/critical a11y issues become fix-round problems for the UX/frontend agent; re-check
before done (bounded).
**Acceptance/tests:** a seeded serious a11y issue drives a fix and re-check.

### T14. Lockfile / risky-change review surfaced, not silently shipped
**Problem:** readiness flagged "1 file needs a careful look: lockfile" (bun.lock changed).
**Files/functions:** readiness `risky changes`, finish report.
**Change:** when a lockfile or other risky file changed, call it out in the end summary and confirm it
was intended (dep actually added), not just listed.
**Acceptance/tests:** a lockfile change is surfaced with the dep that caused it.

### T15. Page/UX/security re-checked on the final tree (anti-stale, generalises T3)
**Files/functions:** readiness, finish line.
**Change:** every gate (tests, tsc, security, page check, UX) is computed on the final tree before
"done"; a change after any gate invalidates it and forces a re-run.
**Acceptance/tests:** a late edit invalidates each stale gate.

---

## P3 — Planning, updates, models, inputs

### T16. Follow-ups update, never rebuild (verify on this run's shape)
**Problem:** the dashboard follow-up planned 10 fresh steps over an app that already had auth/theme;
confirm it edits existing files instead of re-creating them.
**Files/functions:** `agent/followup.ts` (`copyRepoMap`, `compactEarlierTurns`), `agent/plan.ts`
(`updateNodes`, `earlierWork`).
**Change:** a follow-up plan references existing files/components and prefers editing them; add a
check that it didn't recreate files that already exist.
**Acceptance/tests:** a follow-up on an existing app edits, not recreates.

### T17. Plan step dependencies prevent "built before its dependency"
**Problem:** components were referenced before/while siblings were written (import misses). Confirm
step order + the dependency wait is correct for frontend component graphs.
**Files/functions:** `agent/plan.ts`, `agent/step-runner.ts` (dependency waits).
**Change:** a step that imports another step's output waits for it; the plan orders shared components
first.
**Acceptance/tests:** a step importing another's file runs after it.

### T18. Model guidance for 9B coders: stop pasting code / making up results
**Problem:** many recoveries fired this run — "kept writing after its tool call (making up the
result)", "pasting code instead of saving files", "described steps instead of doing them",
"stopped without a word". ornith-1.5:9b needs firmer steering.
**Files/functions:** `agent/small.ts`, `agent/loop.ts` nudges, `agent/prompt.ts`.
**Change:** strengthen the small-model prompt/nudges for these exact patterns; measure how often each
recovery fires.
**Acceptance/tests:** scripted replies exhibiting each pattern are corrected with the right nudge.

### T19. Step budget sizing per plan step for 9B (follow-on to 0c5e111)
**Problem:** the starvation refund (`0c5e111`) helped, but 9B still churns; confirm per-step
`maxSteps`/`FIX_STEPS` are sized for a model that re-reads a lot.
**Files/functions:** `agent/step-runner.ts` (`STEP_MAX_STEPS`), `agent/loop.ts` (`MAX_WASTED_STEPS`).
**Change:** tune budgets; make the waste-refund visible as an event for debugging.
**Acceptance/tests:** a read-heavy scripted run still finishes a step.

### T20. Reviewer "approve" must not pass code that fails tsc
**Problem:** per-step reviewers approved (e.g. "Reasoning approved … 0 blocking") while the tree had
type errors; reviews are model judgement, not tool truth.
**Files/functions:** team review flow, `team.reviews`.
**Change:** a reviewer approval is gated by the step's own tool checks (tsc/tests on changed files)
where cheap; a model "approve" never overrides a failing tool.
**Acceptance/tests:** a step with a tsc error cannot be approved to done.

### T21. Image/file inputs: confirm the reference actually reaches the vision/UX step
**Problem:** the image drove the plan (good), but verify the vision role received it and its notes
shaped the build (design tokens were applied, but the dashboard still didn't match a specific image).
**Files/functions:** `references/` (brief, compare), vision role assignment, `agent/attachments.ts`.
**Change:** log that the reference reached the vision step and its brief; add `compare_to_reference`
at the end for a visual gap report.
**Acceptance/tests:** a reference is present in the vision step's context; a compare runs.

### T22. End summary tells the truth about what works
**Problem:** summary said "Depo ran the app" and listed all steps ✓, which reads as success despite
red readiness.
**Files/functions:** `agent/finish.ts` summary, `tasks.summary`.
**Change:** the summary leads with the readiness verdict (what passed, what is still broken) before
the step checklist.
**Acceptance/tests:** a red run's summary leads with the failures.

### T23. Installer must not install into the user-data folder
**Problem:** the NSIS/MSI bundle installs the app binaries into `%LOCALAPPDATA%\Depo`, which is the
same folder the engine uses for user data (`db\depo.db`, `projects\`, `skills\`, `knowledge\`,
`references\`, `logs\`). Confirmed on 2026-12-10: a currentUser NSIS install placed
`depo-desktop.exe`/`depo-engine.exe` directly beside `db\` and `projects\`. An uninstall could then
delete the whole folder and take the user's projects and database with it.
**Files/functions:** `apps/desktop/src-tauri/tauri.conf.json` (`bundle.windows.nsis`, product name /
install dir), and the engine data-root default (`packages/engine/src/engine.ts` `dataDirs`, the
`%LOCALAPPDATA%\Depo` default; `apps/desktop/src-tauri/src/engine.rs` `DEPO_DATA_DIR`).
**Change:** install the app to its own directory, e.g. `%LOCALAPPDATA%\Programs\Depo`, separate from
the data root; keep the data root at `%LOCALAPPDATA%\Depo` (so existing installs keep their data) and
make sure the NSIS uninstaller never removes the data folder (exclude it, or move data to a path the
uninstaller does not own). Verify an install-then-uninstall cycle leaves `db\depo.db` and `projects\`
intact.
**Acceptance/tests:** after a silent install + uninstall, the data folder and `depo.db` still exist;
the app and data live in different directories.
**Workaround until fixed:** back up `db` and `projects` before uninstalling (done 2026-12-10 →
`E:\Depo-backup\2026-12-10\`).

---

## Folded-in from 2026-12-10-image-followup-stall.md
- Starvation fix `0c5e111` is done/verified — do not redo (context only).
- Issue A → **T7**; Issue B → **T5/T6/T12**.

## Suggested order
T1 → T2 → T3 → T4 (the gate), then T5–T12 (why it was red), then T13–T15 (more gates),
then T16–T22 (planning/updates/models/inputs).
