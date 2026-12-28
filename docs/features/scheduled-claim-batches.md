# Overlapping scheduled issue batches

On the instance responsible for a GitHub repository, open **Chief of Staff →
Schedule → Claim issue**. In the global task settings:

1. Turn **Perpetual** off. Set the cron cadence, for example
   `*/10 * * * *` for every ten minutes.
2. Set **Swarm Mode** to the number of issues each swarm agent should claim in
   parallel, then turn on **Overlap scheduled batches**. Keep the shipped
   claim-issue prompt. A custom claim prompt uses ordinary scheduling even if
   overlap was saved.
3. Check **Chief of Staff → Config** for the overall and per-project agent limits
   (**Concurrent agents** and **Agents per project**).
   Each scheduled tick launches at most one overlapping `claim-issue` swarm
   agent, using one CoS agent slot, as long as global and per-project capacity
   allows.

Later clock slots can start additional `claim-issue` swarm agents while earlier
swarms are still running. These scheduled batch swarms do not wait on the
general app review cooldown. Required approvals and agent limits still apply.
PortOS probes GitHub before queueing, skips issues already claimed by live
branches, PRs, or active tasks, does not queue a second swarm for the same
clock slot or while a previous scheduled batch swarm is still pending, and
keeps the existing GitHub/branch ownership, review, and merge checks so
concurrent swarms pick disjoint issues. The clock slot itself is consumed once.
Full capacity, no eligible issues, or unavailable forge evidence results in no
new run. These slots do not build a backlog and are not replayed later. Nothing
runs back-to-back on completion.

Use this mode on one maintainer instance for the repository. It is not a
distributed lock across independent installs. It leaves manual issue claims
and the original perpetual mode available; it does not change their scheduling.

## One PR per swarm

Turn on **One PR per swarm** (next to Swarm Mode) to ship each swarm as a
single PR instead of one PR per issue. Each fan-out agent claims its issue and
commits locally after its local review, without pushing. Workers run focused
checks for their own changes and defer redundant whole-project builds and test
suites. The orchestrator then merges the finished `claim/issue-<num>` branches
into one `claim/batch-…` branch, resolves conflicts locally, runs the local
reviewers on the combined diff, and runs the repository’s aggregate local
build/test gate once on the final combined head. This applies to Xcode and
non-Xcode projects; native validation uses the shared build lane. Mandatory
per-worktree checks and hosted CI remain required. A single finished child or
a conflict-excluded child runs its deferred gate on its own final head before
shipping. The orchestrator opens one PR with a `Closes #<num>` line per included
issue. That PR goes through the
task's configured PR, review and merge (or hand-off) settings. An issue whose
conflict cannot be resolved without dropping its intended behavior ships on its
own PR afterwards, under the same PR settings. This saves CI runs and avoids merge conflicts between sibling
PRs.
