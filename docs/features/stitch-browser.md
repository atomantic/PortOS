# Stitch loop browser automation

The central **Apps → Stitch** page shows the local browser connection, installed
Stitch CLI and configured credential source, all existing accessible Stitch loops
and recent activity. When Stitch is enabled and the CLI is ready, opening this
page automatically discovers the roster and matches exact connected repositories
to managed apps. Unmatched workspaces appear separately; viewing never enables
automation. Unavailable workspace reads are labeled as incomplete rather than empty. Refresh discovery to read the latest native autonomy modes.
Each managed app (including PortOS) has its own **Stitch** tab. The global Stitch
feature in Settings → Features is off by default; each loop is separately
schedule-off and dry-run by default. Enable a loop on only one installation:
its Start authorization and attempt history are machine-local, not a distributed lock.

Prepare the pinned official CLI through the existing Stitch setup
(Sign in with Google or configure the supported Stitch credential); automation
never installs extra software. Sign in to the official Stitch web site separately
in PortOS Browser. CLI credentials are passed only to the CLI, not the web page.
A detected credential or connected browser is not itself proof of authenticated
workspace access.

Open a managed GitHub.com app’s Work → Stitch tab or the central Apps → Stitch
page. **Configure automation** expands the selected existing loop in place;
the other loops remain visible. Set schedule, interval and dry-run mode, then
save once. PortOS only accepts a workspace with one connected repository exactly
matching that app's Git origin. The official workspace Loops URL is shared by
loops on the same exact workspace/repository. Use **Find workspace URL in
Browser** to read the visible authenticated workspace switcher and Context → Code
repository link, or paste the actual official Loops URL once if verification
fails. A browser repository alias that differs from the Git repository name is
accepted only after the browser proves its exact connected GitHub repository.
The verified route can be reused for sibling loops, and aliased browser paths
are checked against the visible Code repository again before each recommendation
attempt. The returned URL is only a suggestion until you save; browser Start
still revalidates the exact loop and recommendation. No settings are saved merely by
opening the list or finding the URL. Run a dry check after saving. It verifies
the official CLI's current loop,
ACTIVE insights and rank-one task-not-created assessments, and inspects only the
first pending recommendation's visible Start control without clicking. A loop
with no pending candidates does not open a browser tab.

Browser starts require native Stitch's autonomy mode `CREATE_SUGGESTIONS`.
`CREATE_ASSETS` and `SUBMIT_ASSETS` hold browser automation. If you want to use
PortOS instead, the separately confirmed **Switch native mode to Suggestions**
action uses the official CLI to read the exact workspace, repository, loop,
native mode and update time, refuses changed observations, changes only native
autonomy to `CREATE_SUGGESTIONS`, and verifies the readback. This is a remote
configuration change; it does not start recommendations or enable PortOS. Save
local automation off or dry-run first if it was enabled in live mode. There is
no automatic native mode change or retry after an uncertain result. To run live,
explicitly enable the loop and turn off dry-run.
An unattended PortOS update waits for active Stitch work, including detached
rank preparation and server-side browser delivery after a CoS evaluator has
already finished. The maintenance reservation remains held across the quiet
gaps between Starts, receipt confirmation, browser close and report settlement.
Once the updater takes its drain hold, new Stitch runs wait; it does not restart
Chrome in the middle of a recommendation batch. A forced interruption or
unexpected process crash still uses the existing receipt recovery path.

A manual live run or scheduled run starts the currently verified pending
recommended assessments sequentially. Each is revalidated with uncached official
CLI reads immediately before clicking its own exact rank-A Start. New suggestions
wait for the next check. Alternate solutions are never started in Direct mode. One private
scratch tab is reused for the whole exact loop cohort through verified visible
navigation, with at least five seconds of quiet between completed visits in
that retained tab. Opening another scratch page or moving to another loop or
workspace retains the full one-minute quiet interval; PortOS neither repeatedly
reloads nor recreates a page for every Start. The prior scoped navigation rate
limit listener stays alive through the gap and terminal browser cleanup; a
late rate limit still pauses subsequent checks without undoing a confirmed
receipt. PortOS releases the shared browser queue during these pauses and rechecks saved
authorization before navigating again. No GitHub merge or review settings change.

The local attempt is persisted before clicking. If Stitch confirms `taskCreated`
for that exact assessment, the next eligible assessment may start. Task creation
can be asynchronous: after an immediate negative readback, PortOS can make two
additional exact, read-only CLI checks, after 15 seconds and another 45 seconds.
It keeps the original receipt and scoped rate-limit listener, releases the shared
browser queue during these waits, and rechecks local authority before each read.
No page reload, additional Start, or new browser tab occurs during confirmation.
A successful delayed confirmation restarts the five-second same-loop or one-minute
cross-loop quiet interval. If the result is still uncertain, automation stops for
that repository. Future checks at the normal configured interval can reconcile
an exact positive task-created response and evaluate a fresh cohort, rather than
replay old held selections. An exact historical uncertain app decision is updated
to reflect later confirmation, preserving the original batch's time and held outcomes.
PortOS never retries an uncertain assessment or dismisses unexpected dialogs.
Inspect recent activity, and use Stitch's own web UI to investigate a held or
uncertain result. Login, layout, incomplete/ambiguous metadata, and rate-limit
failures are surfaced in audit history. Each loop waits its configured interval
(two hours by default) after the latest recorded check outcome, including held
or uncertain outcomes. If a run was interrupted, its newer recorded attempt or
Start is used instead. Manual dry checks reset this interval but do not start
tasks. Confirmation that a Stitch task was created is not confirmation that
its pull request has opened.
An explicit CLI or top-level browser navigation rate-limit pauses all automatic Stitch loop checks on this
installation for the affected loop's configured interval, even across restarts.
A user-directed manual check can still be requested but does not clear the
automatic cooldown.

The machine-local configuration, bounded audit history, and attempted assessment
IDs are preserved in the local protected store; they are not synced to peers or
restored to another install. An unknown or changed installation identity cannot
start work. Cross-install or out-of-band manual browser Starts are not coordinated,
so do not run multiple independent automations for the same Stitch loop.

## Optional PortOS Metrics reporting

The generic Stitch feature enables authentication and loop discovery without
sending metrics. With an existing API key or Google sign-in, click **Prepare / check Stitch connection** in the generic Stitch setup to prepare the pinned CLI and verify workspace access without configuring reports.
Daily reporting is a separate machine-local opt-in under
**Settings → Features → Stitch → Daily PortOS Metrics reporting**. Save the
reporting workspace, then explicitly enable reporting. Changing the workspace
turns reporting off until the new destination is authorized. Disabling reporting
preserves the destination, credential, rolling context and last-send history;
Stitch automation remains available. Manual Send now is also gated by the
reporting opt-in. Enabling reporting schedules the next daily check rather than
sending immediately. Existing installations that previously enabled Stitch and
saved a reporting workspace retain their reporting configuration during upgrade.

## App-wide CoS evaluation (optional)

Direct browser automation remains the default. On a managed app's Stitch tab
(or its single app-level card in Apps → Stitch), choose **Agent evaluation** to
hold the existing direct loop schedules without deleting their settings or
Start receipts. Verify every accessible workspace for that exact managed
repository with **Find workspace URL in Browser**, save the mode, and keep
dry-run enabled while checking its decisions. Then configure the **Stitch
recommendation evaluation** task on that app's Automation page and its provider
and cadence. Changing mode does not itself enqueue, enable, or run a scheduled
task. The task is on-demand by default. Changing back to Direct explicitly
resumes any previously enabled direct schedules. Automatic app evaluations wait
at least two hours after the last finished or held whole-app report, even if
the provider task was queued much earlier. A deliberate Run Now retains its
existing behavior; install-wide rate-limit and active-run holds still apply.

Each task gathers a complete current CLI roster and all active insight
assessment options across that app's loops, screens the complete candidate summaries, comparison axes and insight context (the full implementation plans are fingerprinted for freshness, not transmitted to the model) and evaluates
one app-wide cohort in a tool-free model invocation. It sees a bounded subset
of relevant committed repository files (not working-tree changes, credentials,
or an unrestricted repository agent). Official list descriptions can be plain text; detail descriptions may be segmented. If the official list omits an insight
description, the evaluator sees the title, candidate summaries and axes,
with description explicitly unavailable; it may skip insufficient evidence.
If the API provides no explicit rank for an otherwise eligible insight,
PortOS can read the exact complete set of visible solution titles and A/B/C
rank letters from the official Solutions view, using the same verified
workspace/repository/loop/insight navigation, one read-only visit per insight
with the conservative one-minute quiet interval. Rank letters can be native image alt
text or the explicit accessible labels on Stitch's letter status circles, with their
matching displayed glyphs. Conflicting or indirect labels are not evidence of rank.
It does not infer rank from list/card order.
Ambiguous or incomplete rank/generation or a mismatched visible title/rank set
holds that insight. Successful browser evidence is bound to the exact raw CLI
generation; execution rechecks the whole CLI cohort and the chosen insight's
complete visible rank/title map on its normal delivery visit. Discovery does
not create Start receipts or expose Start controls to the evaluator. Paced rank
collection is a bounded local background preparation, not a model run: CoS
continues admitting unrelated scheduled tasks, and the original manual request
remains in the durable queue until evidence is ready. A single prepared app
owns the evaluator lane through model judgment and delivery. The short-lived
ready snapshot is consumed once and its raw CLI cohort and grant rechecked
before passing evidence to the model. Revoked, expired, or changed evidence
cannot authorize a Start. Eligible peers remain in the complete cohort. Unrecognized, oversized, incomplete or
changed metadata holds the cohort rather than guessing. A cohort with no eligible assessment records the held insights without invoking a model. The model returns
one compact explicit choice per insight using server-issued, snapshot-local numeric handles (zero means skip). The server expands each choice back to the exact assessment ID and validates the complete cohort before delivery. Default low/medium-risk choices require no repeated rationale; alternatives, high-risk choices, and voluntary skips retain a concise rationale. A partial, duplicate or wrong-insight handle rejects the full evaluation. A
skip is a local report, never a remote dismissal. Choose an app-wide engineering-risk policy: Conservative (known low only), Balanced
(default, known low or medium), or Long-term correctness (also known high when
the repository evidence warrants a durable root-cause fix instead of a
workaround). The policy never bypasses the security gate. Unknown-risk,
ambiguous or already-started insights cannot be started. An unavailable safe model or failed screening
cannot fall back to direct rank-A Starts. Delivery groups the screened decisions by exact
workspace and loop in stable order while preserving the original report order.
It reuses that loop's private tab with the five-second Start interval and waits
one minute before opening a new loop's tab. Every visit still verifies the
visible connected repository and exact recommendation, and each Start repeats
its fresh CLI and receipt checks.

Only the server can execute a validated selection. It rechecks the complete
cohort before delivery, obtains and hash-verifies the exact selected full plans
from that same read, and screens every selected plan in memory through the
mandatory Abuse Guard, in bounded batches where necessary. No Start is
attempted until all selected plans pass; an unavailable guard or withheld
verdict holds the entire delivery. The raw plans never reach the evaluator or
its reports. The server revalidates the individual assessment, connected
repository, current mode, generation and unique visible rank/title control
before a Start. Unknown web layouts hold. Dry-run verifies controls without
clicking. Live mode requires explicit opt-in; the existing quiet browser
pacing, rate-limit holds, durable pending receipts and single-attempt insight
fence apply across both modes. Changing back to dry-run revokes further
live Starts even when the discovery service is unavailable. Existing direct
settings and native Stitch settings are not changed by an evaluation.
An agent completion reports validated choice counts; the app Stitch card
separately reports actual delivery (confirmed, dry-run, held or uncertain)
and stores the ten most recent app reports with default/alternative/skip
counts, loop and insight, default and selected rank/title, and reasons. A held
selected assessment records its checked delivery failure separately from the
model rationale; remaining selections are marked not checked, not falsely
reported as independently failed Starts.
A confirmed task creation is not a guarantee that a PR opened or merged.
No app evaluation or report is federated; configure live mode only on the
installation that owns the Starts.
