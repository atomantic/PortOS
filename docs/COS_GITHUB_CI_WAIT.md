# CoS claim: waiting for GitHub CI

Use a service wait when local validation and the configured review steps are
done, the PR is published on a branch bound to your run, and GitHub's required
PR check is absent, unreadable during an outage, or still pending at the end of
the polling window. A verified runner-capacity failure also qualifies. Keep the PR, issue claim and checkout. Report **blocked**,
not delivered or awaiting approval. A successful manually dispatched run does
not replace a required PR check that GitHub does not recognize.

For a swarm, continue the unaffected PRs first. Only the parent reports one
wait containing all affected PRs. Keep merges serialized and retain every
unfinished checkout. An ordinary test, build or review failure still follows
the usual diagnostic and fix procedure.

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
settle or when a required check failure, merge conflict or requested change
needs action. If the wait expires after six hours, it surfaces a retained hold.
The resumed task checks live ownership, CI and reviews for every recorded PR.
PortOS does not reopen PRs, push empty commits, or bypass branch protection
to make a missing check appear.

If the required CI Gate failed because GitHub never acquired a runner, PortOS
requests one failed-job rerun per watched head with the task's GitHub account.
If GitHub denies the request, PortOS records the reason and keeps waiting
within the original window. A further capacity-only failure on that head
resumes delivery with the failure reason so the claim can inspect the run.
