# siteproof fix

Apply the Fixes ticked in `siteproof/plan.md`, give each one **Proof** on a local preview against a **Baseline** of unmodified main, and ship one PR. Anything not shipped becomes a GitHub issue (a **Deferred Fix**).

Before this: SKILL.md §1–2 (find `SKILL_DIR`, run setup). Below, `S` means `<SKILL_DIR>/scripts` as an absolute path. Run every script from the project root as `node "S/<script>"`. Long steps (Baseline, Speed Proof, checks, UI) take minutes: run them with a generous timeout (10 minutes), and in the background if your agent supports it. If a step gets killed anyway, just run it again: the next step stops the local preview the killed one left running.

**Run each step once.** Every Proof step costs a build and a Lighthouse pass. Don't re-run one "to be sure": `baseline`, `checks` and `ui` each record their result in `siteproof/run.json`, and a second `ui` on the same commit just replays the stored one.

## Hard rules

- **Only the fixer role edits project files.** As the orchestrator you never edit project files; you may only write inside `./siteproof/`. If you play the fixer yourself (no subagents), follow `roles/fixer.md` exactly for that one Fix, then switch back.
- Never stash, reset or discard the user's work. Never `git push` yourself and never force-push: `ship.mjs pr` pushes the branch once, normally.
- Never change lint/TypeScript config or add `@ts-ignore`/`eslint-disable` to make a build pass: `proof.mjs build` rejects such a commit. A Fix that can't build is undone.
- Never deploy.

## Steps

1. **Git preflight.** `node "S/git.mjs" preflight`. Exit code 2 → show its message and **stop** (dirty tree, no Plan, etc.). Otherwise show the branch name and every warning (old siteproof branches / PRs are only warned about, never touched).

2. **Selection.** `node "S/plan.mjs" selected` → `apply` (ticked, in apply order: Speed first, then SEO/GEO), `unticked`, `content`. If `apply` is empty, skip to step 7.

3. **Baseline.** `node "S/proof.mjs" baseline`. It builds and serves the project's own local preview (for OpenNext: the local Workers runtime, no Cloudflare credentials), runs Lighthouse ×3 on mobile and desktop, all checks, and screenshots. The pages it checks (`pages` in its output) are the sample every later Proof run checks again. If the preview can't start, or it exits 1 because the preview's homepage doesn't answer 200, show the error and stop. Checks it lists under `inconclusiveChecks` couldn't be measured: Fixes that rely on them can't be proven this run.

4. **Apply each Fix, in `apply` order.** For each Fix:
   1. Run the fixer role (`roles/fixer.md`, SKILL.md §3) with this envelope (the Fix JSON verbatim from `siteproof/fixes.json`):
      ```
      MODE: apply
      FIX: <fix json>
      SKILL: <SKILL_DIR>
      SCRIPTS: <S>
      PROJECT: <absolute project root>
      ```
      If the fixer answers `CANNOT_APPLY: <reason>`, run `node "S/proof.mjs" undo <key> --reason deferred --detail "<reason>"` and continue with the next Fix.
      If it answers `ALREADY_DONE: <what covers it>`, an earlier Fix already made that change: run `node "S/proof.mjs" undo <key> --reason covered --detail "<what covers it>"` and continue. A `covered` Fix gets no issue — the problem is gone on this branch.
   2. `node "S/proof.mjs" build <key>`. It first checks the Fix commit against siteproof's rules (step `rules`), then runs build, lint and typecheck.
      - Exit 3: the Fix isn't exactly one commit with the `Siteproof-Fix: <key>` trailer on top of the previous Fix, or it left edits outside its commit. Send the message back to the fixer (a follow-up) to commit properly, then re-run build. If it still exits 3, `node "S/proof.mjs" undo <key> --reason broke-build --detail "<the message>"`.
      - Exit 1: **one repair attempt** (step `rules` also covers files the commit must not contain: build output, caches, logs, browser profiles). Send the fixer a follow-up: `MODE: repair` plus the `tail` from the build output. It amends its commit. Re-run `build`. Still exit 1 → `node "S/proof.mjs" undo <key> --reason broke-build --log <log path from the output>`.
   3. **Speed Fix only:** `node "S/proof.mjs" speed <key>`. It measures cumulatively against the previous kept step, keeps the Fix if its Target Metric improved on mobile by ≥ max(10%, floor, run-to-run spread) with no other metric worse by the same margin, and otherwise undoes it (`failed-proof`, with numbers). Report the one-line verdict.

5. **Prove SEO/GEO together.** If any SEO/GEO Fix is applied: `node "S/proof.mjs" checks`. It checks the Baseline's pages again (never pages a Fix made discoverable). A Fix is kept when its checks flip fail → pass; unproven Fixes are undone; a Fix that makes a passing check fail is found by bisecting and undone. A check siteproof couldn't measure (a page timed out, a bot wall) is retried once; if it's still inconclusive it proves nothing and blames nobody.

6. **UI check.** `node "S/proof.mjs" ui`. Screenshots at 390px and 1440px of the homepage, one page per route type and every page a kept Fix touched, compared with the Baseline. A page that differs beyond the threshold is traced to the Fix responsible (bisect), which is undone (`changes-ui`, images kept); the other Fixes still ship. It ends with final Lighthouse + checks for the PR.

7. **Ship.**
   - `node "S/ship.mjs" issues`: every Deferred Fix (unticked, failed-proof, broke-build, changes-ui, content) goes into the single deferred-fix issue, a checklist with one box per problem. An existing open one has its description rewritten to hold every problem it tracks plus this run's; problems are never added only as comments. The PR refers to it (`Refs #N`) and never closes it: the next audit ticks what prod no longer shows.
   - If at least one Fix was kept: `node "S/ship.mjs" pr`. Otherwise tell the user no Fix survived Proof and no PR was opened.
   - `node "S/git.mjs" done`.
   Without a GitHub remote both steps run dry: they write `siteproof/issues/deferred-fixes.md` and `siteproof/pr-body.md` and send nothing.

8. **Report.** `node "S/proof.mjs" status`. Show: PR link (or the dry-run body path), a table of every Fix with its outcome and measured result, the Baseline → final Lighthouse numbers for mobile and desktop, and the issues filed. Keep it short; the PR body has the full proof.
