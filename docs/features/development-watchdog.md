# Development watchdog

The development watchdog reads the open issues and pull requests of the
repositories selected in the Persistent Mind maintainer role, with their
owners. The Mind uses the result as evidence. The watchdog starts no work:
issue claims start from each app's **claim-issue** schedule or from Run now.

The scan covers the role's repositories that the `readPortos` and managed-app
grants also allow. GitHub repositories are supported; other forges report an
explicit blocker. Enabling the role does not enable inference or widen grants.

## When it scans

- When the Mind builds its maintenance context, on a wake or through the
  `maintenance.refresh` tool, and the saved result is older than the role's
  check interval (60 minutes by default) or the role or grants changed. A scan
  of many repositories takes about a minute, so a wake does not wait for it: it
  uses the saved result with its age in minutes, and the new scan runs in the
  background for the next wake. Only the very first scan is waited for.
  `maintenance.refresh` waits for the new scan.
- When someone presses **Rehearse maintenance**. A rehearsal always reads
  again, works with the role off and saves nothing.

No timer runs it. While the Mind sleeps, it makes no GitHub calls.

`POST /api/cos/mind/maintainer/watchdog` with `{ "dryRun": true }` is the
rehearsal, the only run the route accepts. `GET` on the same path returns the
last saved result without a scan.

## What a result contains

`schemaVersion`, `checkedAt`, `complete`, `dryRun`, `blockers`, `apps` and
bounded `recovery` provenance. Each app lists its open issues and pull requests
with a disposition. Pull request rows carry the head SHA, the first observed
time and an evidence fingerprint. A trusted pull request quiet for two hours is
`idle`, so the maintainer can surface it. The watchdog never adopts, resolves,
reviews or merges a pull request: its review loop belongs to the agent that
opened it and to the operator's PR automations (`pr-reviewer`, merge on green).

A saving scan with the `createTasks` grant also completes review follow-up
tasks whose pull request is already merged or closed.

Only the latest result is kept, in the machine-local CoS runtime state.
Full-sync peers take part in ownership reads; unrelated peers do not block the
scan. Failed or capped peer and forge reads stay unknown. A claim branch alone
is not an active agent: an open in-progress claim without local task evidence
remains an explicit unresolved owner.

Recovery rows identify source tasks, agents and blocked categories without
copying private transcripts. The watchdog spawns no cleanup agents and runs no
destructive git cleanup.
