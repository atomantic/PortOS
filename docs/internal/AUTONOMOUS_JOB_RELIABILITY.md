# Autonomous job reliability internals

Module map for the behavior in [autonomous job reliability](../features/autonomous-job-reliability.md).

- **Preflight** (`server/services/autonomousJobs/preflight.js`): runs before a scheduled fire reserves capacity or builds a task. A pinned provider must exist, be enabled and hold its API key; an `appId` must resolve to a repo path on disk; a shell command must pass `validateCommand`; a script handler must be registered. A failure sets `lastStatus: 'blocked_config'` (with `lastStatusReason`) and advances the schedule like a gate skip.
- **Incidents** (`server/services/autonomousJobs/incidents.js`, rules in `server/lib/autonomousJobIncidents.js`): failures normalize to a signature (timestamps, durations, ids and counters stripped, secrets redacted) and persist in `data/cos/autonomous-job-incidents.json`, keyed by `(jobId, signature)`.
- **Unreachable retry ladder** (`server/services/cos/cosJobScheduler.js`): the step (`unreachableRetryStep`) resets on any recorded run.
