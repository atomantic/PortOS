# Stitch loop browser automation

The central **Apps → Stitch** page shows the local browser connection, installed
Stitch CLI and configured credential source, all existing accessible Stitch loops
and recent activity. When Stitch is enabled and the CLI is ready, opening this
page automatically discovers the roster and matches exact connected repositories
to managed apps. Unmatched workspaces appear separately; no loop is automatically
registered. Unavailable workspace reads are labeled as incomplete rather than empty. Refresh discovery to read the latest native autonomy modes.
Each managed app (including PortOS) has its own **Stitch** tab. The global Stitch
Loop feature in Settings → Features is off by default; each loop is separately
schedule-off and dry-run by default. Enable a loop on only one installation:
its Start authorization and attempt history are machine-local, not a distributed lock.

Prepare the pinned official CLI through the existing Stitch setup
(Sign in with Google or configure the supported Stitch credential); automation
never installs extra software. Sign in to the official Stitch web site separately
in PortOS Browser. CLI credentials are passed only to the CLI, not the web page.
A detected credential or connected browser is not itself proof of authenticated
workspace access.

On a managed GitHub.com app, opening Work → Stitch automatically discovers its matching workspaces and loops. Choose Configure loop to register an existing loop for local automation.
PortOS only accepts a workspace with one connected repository exactly matching
that app's Git origin. Paste the official workspace's Loops URL to supply the
browser workspace slug when the CLI does not expose it. Save the desired loop and
cadence, then run a dry check. It verifies the official CLI's current loop,
ACTIVE insights and rank-one task-not-created assessments, and inspects their
visible recommended Start controls without clicking.

Browser starts require native Stitch's autonomy mode `CREATE_SUGGESTIONS`.
`CREATE_ASSETS` and `SUBMIT_ASSETS` hold browser automation; PortOS never changes
this setting. To run live, explicitly enable the loop and turn off dry-run.
A manual live run or scheduled run starts the currently verified pending
recommended assessments sequentially. Each is revalidated with uncached official
CLI reads immediately before clicking its own exact rank-A Start. New suggestions
wait for the next check. Alternate solutions are never started. The browser opens
and closes only its own scratch tab. No GitHub merge or review settings change.

The local attempt is persisted before clicking. If Stitch confirms `taskCreated`
for that exact assessment, the next eligible assessment may start. If Start may
have been dispatched but confirmation is missing, automation stops for that
repository; future checks can reconcile an exact positive task-created response.
PortOS never retries an uncertain assessment or dismisses unexpected dialogs.
Inspect recent activity, and use Stitch's own web UI to investigate a held or
uncertain result. Login, layout, incomplete/ambiguous metadata, and rate-limit
failures are surfaced in audit history. The configured interval applies to
subsequent automatic checks; manual dry checks do not start tasks.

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
