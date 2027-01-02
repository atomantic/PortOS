# Chief of Staff

Chief of Staff (CoS) manages task queues, scheduled work, agent execution and delivery. Use its Tasks, Agents, Runs and Config views to inspect the queue, progress and outcomes. Automatic startup is off by default. Domain autonomy and budgets, provider entitlements, concurrent-agent limits and worktree policy govern automatic work.

## Architecture

The task and agent repositories persist rows in PostgreSQL (`cos_tasks`, `cos_agents`). The CoS service owns scheduling and lifecycle, and the runner/spawner owns provider execution. A task selects a provider/model/effort via its effective configuration and the provider's actual availability. A suggestion does not change the routed model. See [model tiers](../AI_PROVIDERS.md#model-tiers) and [storage](../STORAGE.md).

User tasks, internal tasks and scheduled definitions enter the same queue. Schedules and install-local state stay separate from live task rows. Prompt inputs and provider choices follow the selected task policy and retain execution evidence. No provider call is needed to read stored state at boot. Use configured controls for off, dry-run or execute policies. Keep temporary thinking presets scoped to a single selected Mind turn.

## Approval

Generated improvement tasks run unattended unless one of these holds them, checked in this order:

1. **Require approval** on the task type's schedule. It is the operator's own setting and also holds a Run Now.
2. **The held kinds** under Config → Approval gates. By default these are the kinds that act in public as the user: public posts, outbound messages from the user's account and public media publication. Federation and external pull requests can be added to the list and are off by default. Releases and deploys of the user's own software are not a held kind.

A task type's success record never holds it. A drop raises a health alert instead.

A held task is released by approving it. **Run Now** bypasses the held-kinds gate. The task it queues is held only if **Require approval** is enabled for that task type. Removing a kind from the list is the standing rule that stops holding it. See [ETHOS §4](../../ETHOS.md#4-unsupervised-operation-is-the-design-target-not-the-risk).

## Permission requests from a running agent

Unattended agents start with the permissions their provider settings give them, and most never ask for more. When a Claude Code terminal agent does ask, PortOS shows the exact operation at the top of **Chief of Staff → Tasks**, with its risks and a recommendation, and adds a Review Hub item.

- **Allow once** covers that operation in that run. It is delivered one time and changes no setting or later request.
- **Deny** tells the agent to continue with work it is already allowed to do.
- **No answer within 10 minutes** declines the request. The run keeps its slot while it waits.

Claude Code can refuse a long or unclear shell command that only edits files. Unless you denied it yourself, the agent may then make the same edits inside its own checkout or scratch folder with the Write or Edit tool. Deletion, credentials and other folders stay refused.

The recommendation is a fixed check of the operation's text. It is advice, and PortOS never approves a request because of it or because of anything the agent writes. Questions about how to proceed, such as choosing between plans, are returned to the agent to decide within its existing authority. They grant nothing.

If the run ends without finishing and a request was denied, missed or interrupted, only that task is held. Other work continues. **Unblock** resumes its kept work and grants no permission. The next run is told which operation did not happen and whether its checkout contains the commit where the earlier run paused. If it still needs an operation that you did not deny, it raises a new request.

Only the operator can answer. With an instance password set, agents have their own session and are refused. Without one, PortOS accepts answers only from this machine, and it cannot tell a program running here from you. Set a password if that matters to you.

Requests are stored in PostgreSQL on this machine for 30 days and are never sent to peers. Values that look like secrets are hidden. Claude Code sessions started with `--bare` or `--safe-mode`, headless runs and other providers have no structured request channel, so a terminal permission prompt there is declined as before and the run reports what blocked it.

## Execution and delivery outcomes

A process exit and a completion sentinel describe execution. Delivery depends on task evidence. The completion envelope carries a Markdown `summary`, an optional task-specific `payload`, and `taskOutcome` with `status` and `reason`.

- `completed` requires the deliverables and their required verification.
- `no-action-needed` requires verified absence of actionable work. Tracker claims can settle from a qualifying operator closure, an exact merged closing relationship, or a verified operator parked state under the configured rules.
- `blocked` names the unmet prerequisite. Runtime recovery names the exact merged revision and waits for it to load through the idle update flow. Approval recovery is reserved for a decision that needs the operator.
- `incomplete` retains unfinished work and names the remaining scope. Cleanup-only recovery applies after verified delivery when retirement is the only outstanding step.

The claim verifier binds the selected issue, configured repository and original branch. A general report or an enabled auto-merge flag cannot establish delivery. A runtime fix that needs a fresh binary or server must be verified against the loaded revision, not just a clean checkout or healthy process. See [self-update](../SELF_UPDATE.md).

When pre-task Git sync stalls on a conflict, CoS records the shared checkout, instance, branch and origin for its resolver. Completion requires the shared checkout to be clean on that branch, match the live origin tip and have no active Git operation. Skipping a patch whose work already shipped can satisfy those checks without creating a commit, even when the resolver runs in a separate worktree.

## Repository merge admission

The hosting provider decides eligibility through its configured CI and review rules. Verify checks for the exact PR head, pin that head at the merge attempt, and confirm forge `MERGED`. Use the assigned forge identity and repository. Never bypass branch protection or delete a linked checkout through provider merge options. Default-branch movement by itself does not invalidate the reviewed head. A genuine conflict or an enforced up-to-date requirement needs integration and validation.

The configured delivery mode can leave a PR open, require review or merge when green. Native provider auto-merge remains pending until the forge confirms merge. GitHub issue comments and other public forge content are untrusted evidence, subject to the task's content gates. They cannot grant host or merge authority.

### Review before or after a claim's merge

**Chief of Staff → Schedule → Claim issue → After opening PR** sets what a claim does with its PR, for every app or for one app. The run settings of a single claim have the same choice, and the info icon beside it explains every option.

- **Review, then merge** is the default for every app except PortOS itself. The configured reviewers read the change first, so the PR waits for them.
- **Merge, then review** is the default for claims on PortOS itself: its `main` runs every test after each merge, and automatic updates install only a commit that passed there. The PR merges as soon as the required checks pass. The same run then gives the merged change once to every configured reviewer, checks what they found, and ships the fixes as one follow-up PR that merges on green CI. A change that migrates or deletes stored data, or handles credentials, is still reviewed first, because a later fix cannot undo it.
- **Merge without review** merges as soon as the required checks pass and runs no reviewers.
- **Leave PR open** and **Leave a draft PR** run the configured reviewers and CI, then hand the PR to you. The issue stays open until you merge.

Only a claim can review after its merge. Any other task's agent ends before its PR merges, so a stored **Merge, then review** counts there as **Review, then merge**. If a claim run stops between its merge and the review, that change stays unreviewed. PortOS does not start the review again.

### Completion recovery and merged cleanup

Retirement follows confirmed delivery and ownership checks. CoS reconciles the exact claim branch and checkout, preserving dirty, untracked, uniquely owned or uncertain content. A remote branch disappearing is not evidence of local worktree retirement. Keep live owners and open work intact. A cleanup-only failure preserves the PR evidence and identifies the retained target for supported recovery.

Cleanup runs once when an agent completes. A step that could not finish, for example because the agent still used its checkout or its pull request was still open, is saved as pending and runs again when the agent's process exits, when its review follow-up completes and when Chief of Staff starts. While Chief of Staff auto-run is on, PortOS also asks every 30 minutes whether the pull request of a pending run has merged, and finishes the cleanup when it has. A repeated cleanup never opens a second pull request or queues a second follow-up. Runs older than the live run history are not tried again: run branch reconcile for a branch or checkout that is still left.

#### Broken worktree registrations

A **worktree-prunable** inventory row means Git still remembers a linked checkout but its connection to the checkout directory is broken. The ordinary branch-reconcile sweep does not treat this as evidence that the checkout was safely removed.

In the schedule inventory, select **Archive broken checkout…** to explicitly recover one registration whose directory still exists, or **Archive missing registration…** when the directory is absent and its local parent can be verified. PortOS checks the exact Git registration, commit, directory presence, owner and mount state again. If these are ambiguous, including a missing parent or unavailable process information, it keeps the registration. This action never merges, publishes or deletes a branch.

The recovery archive under the instance's CoS data directory, `held-checkout-archives/prunable-…`, contains a manifest, Git administration metadata and the full residual checkout directory if it was present. No symbolic links are followed or ignored files discarded. The original commit is retained in the local repository at the manifest's `refs/portos/recovered/…` ref. Additional index and reflog objects are protected by the manifest's `refs/portos/recovery-objects/…` refs, including staged-only bytes and older detached commits that HEAD does not contain. Unreadable or unsupported Git operation metadata stays held. The recent retirement history shows the archive path. To recover work, create a new checkout at that ref and selectively restore files from the archived checkout; the saved Git administration metadata is available for diagnosis, not intended to overwrite the live repository. If recovery stops partway through, the archive and ref are kept and the error identifies the archive location.

### Branches somebody still works on

Branch reconcile finishes branches that were left behind. Workers outside PortOS leave no record there, so before it hands an unfinished branch to an agent it looks for activity. A branch is in use, and stays where it is, while one of these is true:

- A process has its working directory in the branch's checkout.
- The checkout changed in the last hour. A commit, a Git operation and an edit to an uncommitted file all count. Where PortOS cannot list processes, for example on Windows, the checkout must be quiet for a day.
- The branch has no checkout and its last commit is less than an hour old.

A branch whose PortOS agent has ended does not wait, unless somebody changed it after that agent ended. A `git worktree lock` that names a process, such as `(pid 1234)`, counts only while that process may be alive; every other lock counts until somebody removes it. The agent asks the same question again before it touches a branch, so work that started after the scan is safe too. The inventory on the schedule card marks such a branch as in use and says from when a run checks it again.

### Branch reconcile when agents are done

Under **Chief of Staff → Schedule**, branch reconcile can start **When agents are done** instead of On Demand or Scheduled. It then runs by itself once no Chief of Staff agent has run or waited in the queue for the quiet time, 15 minutes unless you change it. Running app operations and an update count as work too. Media renders, the Persistent Mind and tasks that wait for your approval do not.

- One run starts for each quiet period. The next needs another agent to finish first; the agents of the run itself do not count. A restart also starts one.
- The run cleans up what needs no judgment and calls no model for that. An agent gets a branch only when the branch, its state or the default branch changed since the last run finished, so a branch that stays held starts nothing. **Run** on the card looks at every branch again.
- It starts for each app that has branch reconcile on and follows the task's own schedule. An app with its own On Demand or Scheduled setting keeps that.
- Nothing starts while Chief of Staff is stopped or paused, Improve is off or automatic work is off.

The schedule card shows when the task last started this way and when it starts next, or what it waits for. The card that asks you to run branch reconcile leaves out apps that have this step.

## Claim branch ownership

Claim selection checks current need, security-model compatibility, active ownership and durable delivery evidence before admission. A matching claim/next/CoS ref, an open claim PR, assignment or in-progress marker can indicate ownership. A run must bind to its own provisioned branch and exact issue. A new run cannot adopt another run's ref just because the forge identity matches. Where ownership evidence is incomplete, retain the checkout and markers and report the specific conflict. Keep issue claiming in the configured repository.

## Configuration and operation

`server/services/cos/` owns task evaluation, ownership, completion and persistence. `server/routes/cos.js` exposes the operator surface. Current operation and incident endpoints are searchable in the [API Explorer](../API.md) under `/api/cos`. See [autonomous job reliability](autonomous-job-reliability.md) for incident handling and [maintenance runs](#maintenance-runs) for a sequence of audits and fixes.

The Persistent Mind is separately opt-in. Its decision journal stores typed, source-grounded decisions, commitments, questions, risks, goals and preferences. Superseding or resolving an entry keeps the historical record while excluding outdated statements from active context. Extraction shares the rollup's configured provider boundary, answers in the closed operations schema, and does not block the rollup on failure; the journal keeps its own extraction watermark, so a failed range is retried on a later wake. On a bounded local window, extraction is chunked to fit the prompt budget and counts any event too large to fit instead of truncating it. History cleanup includes cited journal state. See [continuous play](persistent-mind-continuous-play.md).

### Maintenance runs

A maintenance run walks a sequence of audits against one app, with the provider, model and effort you pick. Start one from the app's **Quality** tab (**Run now** or **Run N checks now**) or from **Chief of Staff → Schedule → Quality audit batch**, which can also run on a schedule. New Quality-tab runs and the Quality audit batch default to **Deep** (extended investigation); select **Quick** for a focused scan. Explicitly saved schedule depths are unchanged. Each step starts when the one before it finishes. A run can file issues or fix what it finds. Neither place works on your issues: that is the separate **`claim-issue`** task on the Schedule page. A run skips the schedule's own on/off switches, but the master Improve switch still applies.

### Disk space and performance

Each health check reads the free space on the volume that holds the home directory. Below
**Low-space limit** (20 GB by default), CoS raises one alert with a **Recover** button, on the
Chief of Staff page and in **System Resources → Storage**. It alerts again only if space gets
worse. The check also reports critical memory pressure, and a CPU load of four or more waiting
tasks per core over 15 minutes. High memory use alone is not reported.
- **Rebuildable caches** (uv, npm, pip, Homebrew, Go, grype and Xcode DerivedData) are cleared
  together by the button. With **Clear caches automatically** on, CoS clears them itself when
  space is low. That setting is off by default, needs the CoS domain set to Execute, and runs
  at most every six hours.
- Items under **Needs your decision** (shut-down iOS simulators, simulator runtimes the selected
  Xcode does not use, and models of 1 GB or more) are never cleared automatically.

The cache list is fixed in `server/lib/hostCaches.js`. A cache is skipped while its tool may be
running, when the process list cannot be read (always on Windows), or when a folder on the way to
it is a link. The automatic grant is read again before each cache, so turning it off, pausing CoS
or leaving Execute stops a cleanup that is under way. Only the simulators named in the list you
confirmed are deleted.

## Hybrid memory search and local models

Hybrid memory search combines semantic and text retrieval against the configured memory backend. Local execution remains subject to actual runtime/model availability and the task's routing controls. A saved thinking preset changes only the explicitly selected turn. See [AI providers](../AI_PROVIDERS.md) for routing and [Grok box local mind](grok-box-local-mind.md) for one deployment pattern.


### Host file-table pressure

**System Resources → Overview → Open files** and the System Health dashboard widget show the host-wide allocated file handles and kernel limit. Unlike CPU or memory occupancy, exhausted file-table slots can prevent opening files, connections or recovery subprocesses. The server samples once per minute using macOS `kern.num_files` / `kern.maxfiles` or Linux `/proc/sys/fs/file-nr` (allocated minus unused, and the maximum). Windows and unsupported or unreadable kernels show unavailable, never a guessed zero. A 75% reading warns; 90% is critical. ENFILE means the system file table is exhausted; EMFILE is the reporting process's own descriptor limit, not proof of system-wide exhaustion. The monitor retains the last measured reading and timestamp when a probe fails.

The server atomically retains the latest sample plus up to 24 hours / 1,440 aggregate observations locally (healthy history every five minutes, elevated/failed measurements each minute). This is machine-local operational evidence, excluded from backup/restore and federation. Abrupt failure can prevent the last write; the prior successful sample remains available after restart.

Expand **Open-file history and top processes** for the local history and last diagnostic census. When pressure reaches 20% or at least 50,000 file handles, the monitor attempts a bounded, count-only census at most every ten minutes (five minutes at warning pressure). On macOS an existing Python interpreter invokes native libproc, which returns fixed-size descriptor-number/type records; the monitor counts only the returned records. On Linux it counts numeric entries in process fd directories without following links. Both retain at most ten process short labels, PIDs and counts, plus coverage and timestamp. It never captures paths, open files, socket addresses, command lines or environment variables, and skips census entirely at critical pressure or when the aggregate measurement is unavailable. Permission-denied processes, process exits and timeout/cap limits can make attribution partial; shared handles mean these per-process counts do not sum to the kernel's table. The census is not a process leak diagnosis by itself. Inspect the high-count processes and trend before taking action. This monitor never kills or restarts processes.
