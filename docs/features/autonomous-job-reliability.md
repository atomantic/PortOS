# Autonomous job reliability

Unattended scheduled jobs stay quiet and recoverable through three local checks. None of them calls a model.

- **Preflight.** Before a scheduled run, PortOS checks that a pinned provider exists, is enabled and has its API key, that the app's repository is on disk, that a shell command is allowed and that a script job is registered. A failed check marks the job **blocked by configuration**, records why, skips to the next scheduled time and raises one incident. The mark clears on the next healthy run. **Run now** is unaffected.
- **Incidents.** The first failure of a kind notifies you. Repeats are counted silently until a 6-hour reminder is due, and a different failure alerts at once. A successful run resolves open incidents. An acknowledged incident stays quiet until a new kind of failure appears. Each job card shows the badge and an **Acknowledge** action. Incidents stay on this machine.
- **Network retries.** A run that fails to start because of a network or DNS error never reached a model. It retries after 5, 15 and 30 minutes, never past the job's next scheduled time, and alerts only after those retries are used up.

Incident endpoints are listed under `/api/cos` in the [API Explorer](../API.md). Implementation is in the [job reliability internals](../internal/AUTONOMOUS_JOB_RELIABILITY.md).
