# CoS claim: waiting for GitHub CI

Use a service wait when local validation and the configured review steps are
done, the PR is published on a branch bound to your run, and GitHub's required
PR check is absent, unreadable during an outage, or still pending at the end of
the polling window. A verified runner-capacity failure also qualifies. Keep the PR, issue claim and checkout. Report **blocked**,
not delivered or awaiting approval. A successful manually dispatched run does
not replace a required PR check that GitHub does not recognize.

The polling window is 10 minutes for a run whose prompt says that it holds a
native build slot. For every other run it is the run's normal CI watch.

For a swarm, let the unaffected PRs merge. Only the parent reports one wait
containing all affected PRs. Retain every unfinished checkout. An ordinary
test, build or review failure still follows the usual diagnostic and fix
procedure.

Add this to the structured completion JSON alongside your summary and any
existing payload. Use the actual PR URL, branch and full published head:

```json
{
  "taskOutcome": {
    "status": "blocked",
    "reason": "GitHub has not attached the required CI Gate to this PR.",
    "recovery": {
      "mode": "github-ci",
      "targets": [
        {
          "prUrl": "https://github.com/owner/repository/pull/123",
          "branch": "claim/issue-456",
          "head": "0123456789abcdef0123456789abcdef01234567"
        }
      ]
    }
  }
}
```

PortOS checks the binding and waits on the originating instance without
restarting the agent. It resumes the original task when the recorded PRs
settle or when a required check failure, merge conflict, requested change or a
branch behind a base that requires up-to-date branches needs action. If the
wait expires after six hours, it surfaces a retained hold. A head that the task
has not waited on before starts a new six hours, for every PR of a swarm wait,
because one window covers the whole wait. Each wait costs one run of the
task's spawn budget, so a task cannot wait without end.
The resumed task checks live ownership, CI and reviews for every recorded PR.
Until then, branch-reconcile treats the recorded branches as owned.

A run whose wait PortOS accepts carries `result.awaitingGithubCi`. It counts as
neither a success nor a failure, and the app's run list, run cards and completion
messages say **Waiting for GitHub**. A refused wait counts as a failure. An
expired wait holds the task; the run record does not change.

The CLI run record carries `outcome: 'waiting'`. Its `success` stays `false`, so
readers check `outcome` first: the Runs tab, the `failed` filter, "delete failed
runs" and the memory "used by" list do not treat it as failed. The
`run.finalized` ledger event keeps `success: false` and has no marker.

Optional checks do not delay the resume. GitHub reports the merge state
`UNSTABLE` when nothing required blocks the merge but an optional check failed
or still runs. PortOS resumes the task when the required checks are green in
that state too. It keeps waiting on `BLOCKED`, where something required is
missing. In every case the run merges only after green required checks on the
pinned head.

A repository that requires no check has no required result to wait for. PortOS
then resumes the task when every check on the PR is done, 15 minutes into the
wait at the earliest, so that a required check has time to attach first.

If GitHub reports no workflow run at all for a recorded head 15 minutes into
the wait (a dropped `pull_request` event, usually an Actions incident), PortOS
retriggers CI with the task's GitHub account, one step per head, least
disruptive first:

1. Update the PR branch from its base. This pushes a merge commit and fires
   `synchronize`. The new head resumes delivery, which must fetch the branch
   before working on it again.
2. If the branch could not be updated, or 15 minutes later there is still no
   run, close and reopen the PR. This fires `reopened` without changing the
   head. Closing disables auto-merge, so the resumed delivery re-enables it if
   the task uses it.

Each step is reserved on the task before PortOS calls GitHub and runs at most
once per head. PortOS never pushes empty commits or bypasses branch protection.

If the required CI Gate failed because GitHub never acquired a runner, PortOS
requests one failed-job rerun per watched head with the task's GitHub account.
If GitHub denies the request, PortOS records the reason and keeps waiting
within the original window. A further capacity-only failure on that head
resumes delivery with the failure reason so the claim can inspect the run.

## The native build slot

Claims for Xcode apps share a small number of build slots on a Mac, one by
default (**Native claim coordinators** in the Chief of Staff settings). A claim
holds its slot for as long as its run is live, because PortOS cannot stop a
live agent from starting another build. So a native claim ends its run when
only GitHub still has work, and the resumed run takes a slot again.

| State of the claim | Holds a slot |
|---|---|
| Queued, or held because all slots are taken | No |
| Run: build, test, review, push | Yes |
| Run: watch CI, at most 10 minutes (to the end in the three cases below) | Yes |
| Run ended, PortOS waits for GitHub | No |
| CI settled or needs action, queued to resume | No |
| Resumed run: merge and clean up, or fix, build and push | Yes |
| Delivered, or held for the user | No |

PortOS stores no slot. It counts the live runs and the runs that are starting,
so a run that dies frees its slot, and a restart finds the same owner.

A claim that resumes goes before native claims that have not started. A claim
that a person starts does not wait for a slot, but it counts as the owner of
one, and its resumed run waits like any other.

Three runs keep their slot and watch CI to the end: the last run that the spawn
budget allows, because no run could resume it; a run whose policy leaves the PR
as a draft, because this wait never ends for a draft; and a run that the user
starts after the six hours have passed, because no time is left to wait.

## A required check is intentionally being replaced

Agents with GitHub workflow-write access can edit workflow files in a branch
and open a normal PR. Do not give
the agent repository-rules administration or bypass normal PR review. Prefer
stable required check names; changing internal jobs usually needs no settings
change. For an intentional migration:

1. If a replacement name does not yet run on main, add it alongside the old
   name in an ordinary PR first. Keep the existing protection until the
   replacements succeed on the default branch.
2. Open a same-repository PR removing the old check. Once all replacements have
   actually passed from its changed workflow, the agent can propose the edit
   with `POST /api/review/required-ci-migrations` and
   `{ appId, pullNumber, head, rulesetId, remove, add }`. Keep the PR and
   worktree available and hand delivery back to the GitHub CI wait. Its
   existing six-hour window still applies.
3. Open the proposal in Review Hub, inspect the linked commit-pinned workflow
   diff and run, and confirm with the instance password. The server uses the
   managed app's configured GitHub account, which must be able to update the
   repository ruleset. GitHub omits bypass actors from the preview API unless
   that account has ruleset write access; PortOS refuses to guess them. Applying is off by default. An operator must export
   `PORTOS_GITHUB_RULESET_MIGRATION_REPOS` with an exact comma-separated list
   of `owner/repo` names and apply it as
   [Change a Server Setting](../TROUBLESHOOTING.md#change-a-server-setting)
   describes for exported settings. This opt-in cannot be set through the agent API.
   No new credentials are issued to agents. The approval
   endpoint refuses agent sessions, API bearer credentials, peers and
   password-free installs. This is an application boundary, not OS isolation
   from an unrestricted local process. It does not remove any rights already
   present in an agent's GitHub credential.
4. PortOS rechecks the PR, the exact rules and the real Actions results, then
   replaces only the specified check with its approved replacements. It never
   merges the PR or approves a code review as part of the ruleset edit. Delivery
   can resume through ordinary required checks and review.

The first version supports active, repository-owned GitHub.com rulesets
targeting only the default branch and changes from one GitHub Actions check
to one or more check names from the same changed workflow. It refuses
ambiguous status evidence, forks, and legacy branch protection that also
requires the old name. A changed head, default-branch revision, ruleset, or
replacement run requires a fresh proposal. Avoid concurrent edits in the
GitHub settings UI: the GitHub ruleset update has no compare-and-swap; PortOS
checks immediately before and after and will not automatically roll back over
a different edit.
