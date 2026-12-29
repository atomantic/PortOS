# Release v13.0.0 - Frame by Frame

Released: 2026-12-29

## ⚠️ Before you update

- **Music generator capability responses changed.** Integrations now read model choices, duration limits and readiness from their selected entry in the engine list. The response contains only the engine list and default engine ID. The old top-level fields are gone, along with two legacy helper interfaces for music duration and video finishing. No feature data is deleted.
- To keep these compatibility interfaces, fork PortOS, stay on v12.0.0 and use **Update from Fork As-Is**.

## Highlights

- **Frame a film for its destination.** Set the output frame per film version, reframe individual shots, and carry the crop through rehearsal, rendering and editable exports.
- **Review footage while you edit.** Film's Ingredients dock brings clips and frames alongside the cut editor, with aspect filters, a maximized view and a restored layout when you return.

## Added

- Publish groups drafts by destination and can prepare single-video posts for scheduling in X.
- Music Video can reuse an imported full-song portrait edit across unfinished Shorts, TikTok and Instagram drafts, choose landscape or vertical video for X, and prepare a separately captioned X follow-up.
- POST offers a Foundation Benchmark when due from the dashboard, Review Hub and post-drill results, while supported drills allow an early save before the first answer.
- PortOS Metrics shows the Learn backlog and skill refresh metrics.
- Eligible waits on Runway, 3D and Sprites can offer an optional practice drill.
- All-apps Issues adds label filters, and managed apps can override shared issue review and merge settings.
- Film shot effects add controls for moving tape bands and color shifts.

## Changed

- Film shows prepared and rendered frame sizes separately and keeps exports with the wrong framing out of the current publish action.
- POST Learn distinguishes due reviews from new cards and introduces at most five new cards per local day.
- Creative Commission gives completed renders a responsive gallery and makes pending requests more compact.
- Settings makes instance feature controls easier to find, adds filtering and expandable credential editors, and improves keyboard access for AI assignments.
- Models brings Abuse Guard status and source policies together and makes media catalog actions and filters easier to find.
- Chief of Staff surfaces capacity and group controls, improves mobile layout, and adds pause and resume controls to its terminal view.
- Film and Timeline playback reduce per-frame interface work, while Writers Room scans Film media usage faster.

## Fixed

- Film playback shortcuts stay available after clicking Stage controls, and clip previews start at the shot's selected source position.
- Writers Room cancels provider work when a polish is canceled and reserves the Live Mode budget before starting a provider call.
- DAW preserves code-lane recordings, keeps clip edits within the session bounds and isolates bounce progress to the active job.
- FableLoom stops abandoned hosted turns when the scene changes, respects microphone stops during startup and removes canceled queued videos from Live Activity.
- Music Video supports correcting saved post links and catches misplaced YouTube URLs.
- Deleting Learn and Memory content clears saved history copies, while genome erasure also clears affected synced snapshots and narrative.
- Mail previews and draft headers are handled more safely, and eligible external calendar or digest text is withheld from Ask providers with tools.
- Accepted image jobs can resume, unavailable media tools produce clearer errors and deleting an orphaned catalog record is distinguished from attempting to delete a consolidated one.

## Removed

- The flattened music generator capability fields, the one-argument music duration helper interface and the legacy video finish target helper export. Existing feature data is preserved.

## Full Changelog

[Compare v12.0.0 and v13.0.0](https://github.com/atomantic/PortOS/compare/v12.0.0...v13.0.0)
