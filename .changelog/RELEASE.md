# Release v7.0.0 - Rehearsal Mix

Released: 2026-12-17

## ⚠️ Before you update

- **OpenClaw is retired.** The OpenClaw page, chat, API, feature toggle, and environment settings are removed. Your saved OpenClaw configuration stays on disk and can be deleted in **Data Manager → Retired feature data**.
- **Automatic goal-fidelity follow-up is retired.** Findings no longer file tracker issues or queue agents automatically. The upgrade clears the retired settings and keeps historical findings and follow-up notes. Use **Investigate findings** on the agent card to follow up.
- **Calendar Sync is gone from AI Assignments.** Google and Outlook calendar sync continue directly through their providers. Any saved AI provider preference stays on disk without taking effect.
- **DAW Synth preview and bounce have a new contract.** The browser now draws the Synth lane preview and supplies the compiled score when you bounce. Integrations using the old server preview endpoint must update to the new contract.
- To keep any of the old behavior, fork PortOS, stay on v6.2.0, and use **Update from Fork As-Is**.

## Highlights

- Rehearse a Writers Room screenplay in **Create → Film** with timed action, dialogue, and sound cues, then edit passages in the same workspace.
- Bounce DAW Synth lanes from the same score you hear during playback, including the shipped demos and lanes that run for the full session.

## Added

- Compare gallery takes against a Film scene and carry editable scene details into Image Gen and Video Gen.
- Archive a Music Video project from the library to remove it from navigation while retaining its history.
- Stop image-to-3D renders, Three.js generation, deck prompt jobs, and media collection consolidation from their respective screens.
- Tune Skill Curator thresholds and external skill directories in the curator panel.
- See what each Feature Agent run did and reopen its recorded output.
- See the next manual step on a Privacy opt-out case.
- Audit the pages and API endpoints of a running install, and look up validated request fields and common response shapes in the API reference.

## Changed

- Load Music Video panels, clips, and gallery previews as needed so you can get to the editor and media sooner.
- Browse 3D models, decks, media collections, and Creative Director lists with lighter list views.
- See edits to storyboards, media collections, mood boards, music records, decks, and 3D models reflected in open views as they happen.
- Keep small-screen focus inside open drawers and use Escape to close the top drawer first.
- Load the shell and local runtime setup with less work up front.

## Fixed

- Reconnect to active Music Video research after reloading, and cancel a final render when you stop an autonomous Music Video run.
- Open rendered clips in History, recover conflicting timeline edits, and prevent duplicate Generate and Render submissions.
- Recover stalled Code Animation pilot captures and keep sampled export frames from freezing under load.
- Surface results, errors, and cancellation controls when you reopen Image Gen during a render.
- Keep unsaved changes recoverable in the DAW and preserve a recorded Suno submission when session autosave runs.
- Autosave Music Code while you type and offer Undo when switching languages clears the editor.
- Preserve the last successful 3D model, rig, or animation after a failed refinement.
- Recover from voice capture failures and stop voice previews when leaving settings.
- Keep completed practice drills after a reload.
- Keep Process History paging through older entries, including after a deletion.
- Reconcile interrupted saved-post triage and retain private Mind journals across backup and restore.
- Limit access to private operator data and keep private agent records off peer activity feeds.

## Removed

- Retired the OpenClaw integration, including its chat, routes, feature flag, and environment settings.
- Removed automatic issue filing, agent queuing, and false-positive reporting from goal-fidelity review.
- Retired the Calendar Sync AI assignment.
- Removed the DAW's server-rendered Synth lane preview and its endpoint.

## Full Changelog

[Compare v6.2.0 and v7.0.0](https://github.com/atomantic/PortOS/compare/v6.2.0...v7.0.0)
