# Overlapping scheduled issue batches

On the instance responsible for a GitHub repository, open **Chief of Staff →
Schedule → Claim issue**. In the global task settings:

1. Turn **Perpetual** off. Set the cron cadence, for example
   `*/10 * * * *` for every ten minutes.
2. Set **Swarm Mode** to the maximum issues per batch, then turn on
   **Overlap scheduled batches**. Keep the shipped claim-issue prompt. A
   custom claim prompt uses ordinary scheduling even if overlap was saved.
3. Check **CoS Settings** for the overall and per-project agent limits.
   The smaller number of available slots constrains the batch. A batch of six
   with two available slots queues at most two issues.

Each issue gets its own normal CoS agent, not a worker hidden inside a swarm
coordinator. Later clock slots can pick up different issues while earlier
agents are still working. These exact-issue tasks do not wait on the general
app review cooldown. Required approvals and agent limits still apply. PortOS skips issues already represented in either
queue, does not queue a second exact claim if admissions race, and keeps
the existing GitHub/branch revalidation, review, and merge checks. The clock
slot itself is consumed once. Full capacity, no eligible issues, or unavailable
forge evidence results in no new run. These slots do not build a backlog and
are not replayed later. Nothing runs back-to-back on completion.

Use this mode on one maintainer instance for the repository. It is not a
distributed lock across independent installs. It leaves manual issue claims
and the original perpetual mode available; it does not change their scheduling.
