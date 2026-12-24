---
name: portos-ship
description: PortOS shipping procedure — pushing, PR model attribution label, review reuse, hosting-provider merge authority, post-merge worktree/branch teardown, releases and the release quality snapshot. Invoke before pushing a branch, opening or merging a PR, cleaning up a merged checkout, or cutting a release.
---

# Shipping PortOS changes

The hard prohibitions (no `--delete-branch`, no bypass of repository protections, no `--force` server-side sync) stay in root `AGENTS.md`, because they guard destructive actions.

## Branches and releases

- A version-bump PR into `main` publishes from its merge commit. Follow
  [the canonical release procedure](../../../docs/VERSIONING.md#creating-a-release)
  in place of slashdo's generic recipe.
- Release notes live in the single `.changelog/RELEASE.md` (heading version = `package.json`, under 100 KB), overwritten per release; GitHub Releases and tags are the archive ([guide](../../../.changelog/README.md)). Don't write it during development.
- Release only within an authorized release workflow (`/do:release`), never because of commit count. `package.json` reflects the last release; don't bump it during development.
- **Release quality snapshot**: after publication, `npm run quality:snapshot` on the install with audit evidence publishes numeric local assessments (no provider calls, no private run prose) into `.quality.json` through an immediately merged PR, or commits nothing and says so. It goes to the next release.

## Before pushing

Check branch, upstream and working-tree state, preserve unrelated changes, and commit the intended work. Fetch the workflow's intended base explicitly (a feature branch's tracking branch is not necessarily the default branch) and integrate only when needed under the merge policy below. Every push needs pregate on its resulting commits, also after a later rebase. It only scans for hidden content and lints the changed files. Hosted CI runs the guards and tests, so don't run suites here before a push beyond the tests you wrote or changed. Don't start a full CI run by hand for a PR either: `main` runs every test after the merge. Where `git config core.hooksPath` prints `.githooks`, `git push` runs it, so don't run it by hand first. Otherwise run `npm run pregate`, then push. The hook skips a remote branch deletion and a push whose commit is not checked out; `git push --no-verify` bypasses it. Don't blindly pull with autostash.

## Red CI

Run `npm run ci:why -- <run id or PR number>` before reading job logs or changing code. It names each failing file, its first assertion line and local command, and whether other branches or `main` failed it in the last 24 hours. It is read-only and exits non-zero when a GitHub read fails.

Every test job has already run its failed tests twice, so a rerun of the job tells you nothing new. The server and client test jobs end by naming the failures your change caused. Fix those. A test that fails on the base commit too does not count, so leave it to the open `main is red` issue. The other jobs don't compare: a file that also fails elsewhere there is likely inherited, so confirm it in that run and don't file a second fix.

End the commit that fixes the failure with `CI-Failure: <label> <test file, or job when no test failed>`, one line per cause. Choose the label from the fix and not from the failing test: [the labels](../../../docs/TESTING_STRATEGY.md#label-each-ci-failure) separate a real bug from a test that only followed an intended change, and `npm run audit:ci-outcomes` uses them to decide which tests stay.

## PR attribution labels

- **Best-effort, never verified.** Nothing reads the `implementer:` label back, so attribution is one label call at PR creation with no read-back, repair or failure report; a failed label never blocks a PR.
- **Opener**: `implementer:<model>` (`implementer::<model>` on GitLab) from the run's **PR Model Attribution** section, else the model your host's execution context verifies (`normalizePlannerId` in `server/lib/dispatchLabels.js`); omit it rather than guess from the provider, reviewer, issue labels or self-identification. A delegated opener uses its own model; a resumed PR keeps its original label.

## Reviews

**Reuse applicable reviews.** Check existing decisions and the reviewed revision before requesting a review. Failed CI or base movement alone is not a reason for another round: fix CI first, and request a fresh round only for material unreviewed changes or an explicit requirement. A main integration keeps approval only when its applicability is verified; keep the historical reviewed head, never claim a new inspection, and obey GitHub's requirements.

## Merge authority

**The hosting provider owns merge eligibility.** Use the assigned repository/PR and account; the forge's rules and normal merge API/CLI decide. Never change protections. Use admin merge only when both `autoApprovePR` and `adminMerge` are enabled and a required review is the sole blocker after required CI passes on the pinned head. Don't require any extra PortOS admission, attestation or combined-tree certificate. Pin the current PR head. Provider-confirmed `MERGED` (including auto-merge) is delivery; enabled/queued is pending and an API error is unknown. Do the documented validation and requested review, but don't recertify after the merge. Default-branch movement alone needs no rebase, new CI or review; integrate only for real conflicts, an enforced up-to-date rule, a demonstrated integration defect, or a required check that passed more than an hour ago. For such a check, run `gh pr update-branch <number>` and turn on auto-merge, so the fresh check decides: 3 of 14 pull requests merged on an old check broke `main`, against 8 of 261 others (December 2026).

## Merge and teardown

**Finish authorized merges and teardown before reporting success.**

- Never pass `--delete-branch` to `gh pr merge` (including fallbacks), since it can remove another linked checkout.
- Pin every attempt to the CI-verified head, and verify remote `MERGED` before cleanup. The forge is the source of truth for pushed and merged state; don't re-derive it with local archives.
- Once a PR is merged at the local tip and no active agent owns the checkout, remove the worktree (ignored, untracked and uncommitted files included) and branch directly (`git worktree remove --force` + `git branch -D`), with no retirement-review service; that authorizes discarding this checkout's own files, never another checkout or ref. An unmerged checkout keeps its work in place. Stop your own test or gate runs in the checkout before `git worktree remove --force`; if Git still reports `Directory not empty` and `git worktree list` no longer names the path, delete that directory.
- Delete only the authorized remote ref, with an expected-head lease; an advanced ref or unmerged held checkout stays intact with a tracked handoff.
- Recheck ownership, release only this task's locks, and delete only the explicitly named local branch, never one inferred from its upstream. Preserve other owners' locks and manual handoffs, and name the owner, blocker and next step of any work left behind.
