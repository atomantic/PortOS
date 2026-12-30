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
A manual live run or scheduled run starts the currently verified pending
recommended assessments sequentially. Each is revalidated with uncached official
CLI reads immediately before clicking its own exact rank-A Start. New suggestions
wait for the next check. Alternate solutions are never started. One private
scratch tab is reused for the whole cohort through verified visible navigation;
there is at least one minute between browser visits, including across loops.
PortOS releases the shared browser queue during that pause and rechecks saved
authorization before navigating again. No GitHub merge or review settings change.

The local attempt is persisted before clicking. If Stitch confirms `taskCreated`
for that exact assessment, the next eligible assessment may start. If Start may
have been dispatched but confirmation is missing, automation stops for that
repository; future checks can reconcile an exact positive task-created response.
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
