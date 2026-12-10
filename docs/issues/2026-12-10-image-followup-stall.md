# Image "build this dashboard" follow-up — after the step-budget fix

**Date:** 2026-12-10
**Task investigated:** `tsk_01a25b02fa1bcc9b05fe534e1a8c` (TeamTasks), rerun of the dashboard
follow-up at 22:51–23:18 with commit `0c5e111` (step-budget starvation fix) live.
**Status:** read-only diagnosis. No code changed, nothing committed. This is a brief for another
Claude Code instance to implement.

## TL;DR

The starvation bug is **fixed**: this run finished **all 10 of 10 steps** and built the dashboard
(the earlier run finished 0 of 6). The relief from `0c5e111` worked. But the owner still "can't see
the dashboard," and the run exposed **two new, separate bugs**:

- **Issue A (why the owner sees nothing):** the dashboard page is built but **nothing links to it**.
  After login the app never navigates to `/dashboard`, and no nav/menu points there.
- **Issue B (mess that can break the build):** six component files were written to the **project
  root** instead of `fe/components/`, duplicating the correct copies.

Neither is the step budget. Do **not** re-touch `0c5e111`.

## Evidence

Task summary (DB `tasks.summary`): *"The team finished all 10 tasks … Depo ran the app. Running
now: Next.js app in fe"*. All 10 step rows are `✓`.

### Issue A — the dashboard is not reachable
Workspace `C:\Users\User\AppData\Local\Depo\workspaces\tsk_01a25b02fa1bcc9b05fe534e1a8c\tree`:
- `fe/app/dashboard/page.tsx` and `fe/app/dashboard/layout.tsx` **exist** — the page was built.
- A scan of every `fe/**/*.tsx` for the string `dashboard` returns **only the dashboard's own two
  files**. No other file references it: not `fe/app/login/page.tsx`, not `fe/app/page.tsx`, no nav
  component. So after sign-in the user lands on the home/login page with **no redirect and no link**
  to `/dashboard`. The route works if typed by hand, but the UI never takes you there — which reads
  as "the dashboard isn't there."

This is a **request-check / plan gap**: Depo verifies the page *files* exist (`request-check.ts`
`requestedParts` → pages), but not that the page is *reachable*. "Build this dashboard" on an app
that already has login should also wire it in.

### Issue B — files written to the wrong directory
Project root of the same tree contains stray component files that belong under `fe/components/`:
`LineChart.tsx`, `DonutChart.tsx`, `GaugeChart.tsx`, `DataTable.tsx`, `Field.tsx`,
`dashboard.test.tsx`. The **correct** copies also exist in `fe/components/`, so these are misplaced
duplicates at the repo root.

Mechanism (events at 23:00:36 and 23:07:05): *"The model was pasting code into its reply instead of
saving files, so Depo stopped it. Depo saved the N new files."* That salvage path is
`packages/engine/src/agent/codedump.ts`:
- `blockLabel(text, b)` (~line 135) reads the path from a fenced block's label. The model's blocks
  were labelled with a **bare filename** (e.g. `LineChart.tsx`), no directory.
- `saveNewFiles(...)` (~line 190–205) writes each block to `path.join(root, label.path)` — so a bare
  label lands at the **project root**, never beside its siblings in `fe/components/`.

There is no directory inference: a salvaged `LineChart.tsx` is dropped at root even though
`fe/components/LineChart.tsx` already exists.

## Proposed fixes

### Fix B1 — resolve a bare-filename salvage to the right directory
In `packages/engine/src/agent/codedump.ts`, when a block label has **no `/`** (bare filename):
1. If a file of that exact name already exists somewhere under the project, write **there** (nearest
   existing sibling wins; prefer a single unambiguous match).
2. Else, if the project has one obvious app dir for that kind of file (a `.tsx` component when the
   project has `fe/components/`), place it there.
3. Else, keep current behaviour but have the loop emit a visible note so it is reviewable.
Apply the same resolution wherever `saveNewFiles` / block salvage computes the write path (check
`agent/blocks.ts` `changeForExisting` / `pathIn` use the same helper so SEARCH/REPLACE new-file
blocks get it too).

### Fix B2 — guard against stray files at the repo root
When the project has a clear sub-app layout (`fe/` and/or `be/`), a `write_file` whose path is a
bare `*.tsx`/`*.ts` component at the **project root** should be relocated (per B1) or refused with a
message telling the model to use `fe/...`. Consider extending the existing `refuseWrongPlace` /
`misplacedFiles` logic (`agent/request-check.ts`) to cover root-level component files.

### Fix A — a requested page must be reachable, not just present
In `packages/engine/src/agent/request-check.ts` (`requestedParts` / the page-exists check used by
`checkDone`): when the request names a page (e.g. `/dashboard`) **and the app already has auth**,
also require that the page is linked — i.e. some other source file references the route (a
`router.push('/dashboard')` / `redirect('/dashboard')` after login, or a `<Link href="/dashboard">`
/ nav entry). If the page files exist but nothing links to them, push back with a fix step:
"link `/dashboard` from the app (post-login redirect or nav), it is built but unreachable." Keep it
scoped to pages the request names, to avoid false positives.

## Tests to add
- **codedump (Fix B1/B2):** a salvaged code dump whose block is labelled with a bare `LineChart.tsx`,
  in a project that has `fe/components/LineChart.tsx`, is written to `fe/components/`, not the root.
  A second case: a bare `*.tsx` with no existing sibling, in a project with `fe/components/`, lands
  in `fe/components/`. A `write_file` of a bare root-level component in an `fe/ + be/` project is
  relocated/refused.
- **request-check (Fix A):** a request naming `/dashboard` where `fe/app/dashboard/page.tsx` exists
  but no file links it returns a "not reachable" problem; once a `router.push('/dashboard')` or
  `<Link href="/dashboard">` exists, it passes. Guard that a linked page does not report a problem.

## Out of scope
- The step-budget starvation fix (`0c5e111`) — already done and verified; leave it.
- Model choice: this run used ornith-1.5:9b as coder; it looped less than before but still pasted
  code and needed many "stop pasting / stop making up results" recoveries. Not a code bug to fix here.
