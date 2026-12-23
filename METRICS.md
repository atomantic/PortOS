# Metrics — PortOS

PortOS uses a small set of product-success signals in addition to infrastructure
and agent-run health. The purpose of these metrics is to identify where the app
should make the next user action easier or more visible.

| Product outcome | Goal | Signal | Healthy direction |
| --- | --- | --- | --- |
| Daily POST engagement | Cognitive training is a daily exercise | Whether scored POST or training activity occurred today; active days in the last 7 and 30 days; 30-day adherence (active days out of days since POST was first used, capped at 30); unified streak | Activity today and at least 5 active days in 7 |
| Learning progress | POST makes the user measurably sharper | Per-domain score over the last 14 days against the 14 before; memory items, items due and average mastery; skill re-verification retention | Domain scores rising or holding, nothing overdue |
| Creative feedback loop | Nightly commissions improve through user taste | Completed renders, unrated completed renders, oldest unrated age, and feedback coverage | Every completed render reviewed, preferably within 24 hours |
| Action discoverability | The app turns a detected gap into a visible next step | Daily-action projection and reminder delivery are available without an AI call | The user can open the exact POST launcher or commission run from the action |

## Source of truth

The live values are derived by the read-only
`server/services/portosProductMetrics.js` service from the local POST,
creative-commission, and Creative Director stores. The metrics preserve an
explicit `unavailable` status when a source cannot be read.

Layered Intelligence gathers the same aggregate values as its PortOS-only
`productMetrics` source. It receives counts and ages, not commission names,
briefs, prompts, or other record contents, and the source never invokes an AI
provider.

## PortOS Metrics report

`server/services/portosMetrics/report.js` assembles the signals above into one
versioned report (`schema: "portos.metrics"`, `version: 1`) with a 30-day daily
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
derived from the POST and creative-commission stores on every read.

### POST prompt funnel

`post.funnel` says why a POST day was missed. For each prompting surface
(`dashboard`, `review` for the Actions queue, `reminder`) and for `direct`
practice it gives the number of local days, in the last 7 and 30, on which the
prompt was `shown`, the launcher `opened` from it, and practice `started` and
`completed`, with step conversion percentages. A step counts once per surface per
day and implies the earlier steps. `started` and `completed` are credited to
every surface the launcher was opened from that day, so rows are not additive.
Morse, wordplay, rhetoric and memory trainers report no separate start, so an
abandoned run there stays at `opened`. The counts are machine-local in
`data/meatspace/post-funnel.json`; an unreadable file reports `unavailable`.

## Optional Stitch Loop reporting

External reporting stays opt-in and outbound only. PortOS never exposes the
report through a public endpoint; see the security model in `AGENTS.md`.

The `stitch-loop` instance feature (Settings › Features, off by default, per
install) sends this same report once a day to a Google Stitch Loop workspace
(`server/services/portosMetrics/stitchReporting.js`). Save the workspace id on
Insights › PortOS Metrics. The first send downloads the pinned Stitch CLI
(`server/runtimes/stitch`) into PortOS's private tools folder; an install with
the feature off never downloads, spawns or sends anything. One rolling Stitch
context (`dataSource: portos-metrics`) is created once and then edited in place.
Sign in once on that machine with `npx @google/stitch login`, or set
`STITCH_API_KEY` in the PortOS environment; PortOS stores no Stitch credential.
