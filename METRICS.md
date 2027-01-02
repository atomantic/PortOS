# Metrics — PortOS

PortOS uses a small set of product-success signals in addition to infrastructure
and agent-run health. The purpose of these metrics is to identify where the app
should make the next user action easier or more visible.

| Product outcome | Goal | Signal | Healthy direction |
| --- | --- | --- | --- |
| Daily POST engagement | Cognitive training is a daily exercise | Whether scored POST or training activity occurred today; active days in the last 7 and 30 days; 30-day adherence (active days out of days since POST was first used, capped at 30); unified streak | Activity today and at least 5 active days in 7 |
| Learning progress | POST makes the user measurably sharper | Per-domain score over the last 14 days against the 14 before; memory items, items due and average mastery; skill re-verification retention | Domain scores rising or holding, nothing overdue |
| Creative feedback loop | Nightly commissions improve through user taste | Completed renders, unrated completed renders, oldest unrated age, and feedback coverage. Each picture, clip or tune of an idea set counts as one render, rated by its own rating or note; ideas that are only text are not renders | Every completed render reviewed, preferably within 24 hours |
| Action discoverability | The app turns a detected gap into a visible next step | Daily-action projection and reminder delivery are available without an AI call | The user can open the exact POST launcher or commission run from the action |

## Source of truth

The live values are derived by the read-only
`server/services/portosProductMetrics.js` service from the local POST,
creative-commission, and Creative Director stores. The metrics preserve an
explicit `unavailable` status when a source cannot be read.

## PortOS Metrics report

`server/services/portosMetrics/report.js` assembles the signals above into one
versioned report (`schema: "portos.metrics"`, `version: 2`) with a 30-day daily
series. Adding a field keeps the version; changing a field's meaning or removing
it bumps it. The report carries counts, scores, percentages and dates only, never
memory item titles, commission names, prompts or answers, so the same report is
safe for every reader:

- **Insights › PortOS Metrics** (`/insights/portos-metrics`) shows it.
- **`GET /api/insights/portos-metrics`** serves it.
- **`metrics.report`** gives it to the Persistent Mind and CoS agents that hold
  the `readPortos` grant, so they can judge whether a change helped.

A disabled feature reports `disabled` and an unreadable store reports
`unavailable`; neither is zero activity. The report itself is not persisted: it is
derived from the source stores on every read.

### Learning difficulty

`post.learning.difficulty` reports current ladder rungs across `multiplication`,
`powers`, `appliedNumeracy`, `mathLadders`, `cognitive`, and `morse` (additive
under `version: 2`).

`learning.difficulty.morse` summarizes the Morse Koch ladder as
`{ status, level, maxLevel, levelSet }` from `data/meatspace/post-morse-progress.json`
without reading per-item sent/guessed pairs, confusion matrices, character accuracy
lists, or user settings:

- **Fresh install**: `status: "ok"`, `level: 2`, `maxLevel: 41`, `levelSet: false`.
- **Disabled**: when `topics.morse.enabled === false` or `morse.enabled === false`
  in POST config, `status: "disabled"` while retaining the last known Koch level.
- **Unavailable**: when `post-morse-progress.json` cannot be read or fails strict
  validation, `status: "unavailable"` with `reason: "morse-progress-read-failed"`
  (and `null` level fields) without failing other POST metrics. When
  `post-config.json` itself cannot be read, `status: "unavailable"` carries
  `reason: "post-config-read-failed"`.

### Outputs

`outputs` (`server/services/portosMetrics/outputs.js`) says whether
self-improving output is getting better. Each source carries `last7` and
`last30`, and each fails on its own. A window counts the items **produced** in the
last 7 or 30 days; the other figures describe those same items.

`cosAgentRuns` carries `produced` (completed user-task agent runs) and
`succeeded` (those whose run outcome was success). A run handed to a resume or
relaunch has no outcome, so only its continuation counts. PortOS does not ask you
to rate runs.

The other sources measure the user's own judgment with `produced`, `rated`,
`approvalRatePct` and `medianFeedbackHours`. An approval rate or median with
nothing to measure is `null`, never 0.

| Source | Produced | Rated | Approved | Feedback time |
| --- | --- | --- | --- | --- |
| `persistentMind` | Completed wakes and the Mind's drafts in the Ideas feed | Has an owner thumbs up or down | Thumbs up | First rating after the wake; latest rating after the draft |
| `creativeDirector` | Video cuts from productions no commission started | A rough/final-cut review verdict, or a good/bad rating on the video | Latest verdict is approve or thumbs up (else a good rating) | First review verdict after the cut; a media rating alone has no time |
| `mediaGen` | Images and videos made, not uploaded, excluding commission output and Creative Director cuts | Your own good/bad rating | Good | Always `null`: ratings record no time |

Limits of the retained history: `persistentMind` sees only the events still in
the bounded Mind ledger, and it is `disabled` while the Mind is turned off.
`mediaGen` counts Mind drafts too, which `persistentMind` also counts.

### POST prompt funnel

`post.funnel` says why a POST day was missed. For each prompting surface
(`dashboard`, `review` for the Actions queue, `reminder`) and for `direct`
practice it gives the number of local days, in the last 7 and 30, on which the
prompt was `shown`, the launcher `opened` from it, and practice `started` and
`completed`, with step conversion percentages. A step counts once per surface per
day and implies the earlier steps. `started` and `completed` are credited to
every surface the launcher was opened from that day, so rows are not additive.
A session starts when its run begins; a Morse, wordplay, rhetoric or memory
trainer starts when a practice mode is entered. The counts are machine-local in
`data/meatspace/post-funnel.json`; an unreadable file reports `unavailable`.

## Optional Stitch Loop reporting

External reporting stays opt-in and outbound only. PortOS never exposes the
report through a public endpoint; see the security model in `AGENTS.md`.

The `stitch-loop` instance feature (Settings › Features, off by default, per
install) sends this same report once a day to a Google Stitch Loop workspace
(`server/services/portosMetrics/stitchReporting.js`). Set it up on
Insights › PortOS Metrics or under the feature's toggle in Settings ›
Features. The first sign-in or send downloads the pinned Stitch CLI
(`server/runtimes/stitch`) into PortOS's private tools folder; an install with
the feature off never downloads, spawns or sends anything. One rolling Stitch
context (`dataSource: portos-metrics`) is created once and then edited in place.
Sign in with **Sign in with Google** on the same card: PortOS starts the
Stitch CLI's own Google sign-in and opens it in a new tab. Google returns to the
CLI on that machine's loopback address, so finish it in a browser on that
computer. The session stays in `~/.stitch`. Once signed in, the card lists your
Stitch workspaces (a lone one is preselected); nothing is sent until you press
**Use for daily reports** on the one that should receive this install's metrics. Loop's API
refuses API keys, so a saved `stitch` credential or `STITCH_API_KEY` is used only
when there is no Google sign-in. PortOS turns on the CLI's Loop commands for its
own calls (`STITCH_YOLO=loop`) and leaves the owner's `~/.stitch.json` alone.
