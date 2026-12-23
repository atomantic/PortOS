# Release v9.0.0 - Worlds in Motion

Released: 2026-12-23

## ⚠️ Before you update

- **Legacy API compatibility is retired.** Ten endpoints used by browser builds older than v2.141 now return 404, and eye exam lookups require the record's ID instead of its position in a list. Reload old browser tabs and update integrations that call the retired endpoints. No feature or stored user data is removed by this change.
- **CoS Learning's failure predictor is retired.** Tier recommendations use measured routing outcomes and recent failures, and the old prediction-quality field and failure-signal fallbacks are gone. The stored prediction window is ignored and removed on the next save.
- **CoS goal-fidelity completion review is retired.** Finished runs no longer receive this advisory diff-versus-task review, the Code Reviewers follow-up settings and Investigate findings button are removed, and its saved settings and unresolved holds are cleared. Previously recorded results still display; no data directory or database table is removed.
- To keep the retired behavior, fork PortOS, stay on v8.3.0, and use **Update from Fork As-Is**.

## Highlights

- Create worlds from a linked universe and mood board, have a concept agent propose new cast, objects and environments, then develop matching views and checked surface maps with your chosen image models.
- Direct live and recorded avatars with Vivix, and use the shared Shot Studio to audition, retime and refine Film and Music Video takes.
- Record a DAW visualizer with animated Chimera vocalists, check a mix for loudness and stereo balance, and render long Synth lanes directly on the server.
- Track learning, daily practice and feedback in PortOS Metrics, with optional aggregate reporting to Stitch.
- Start with a Daily Focus dashboard and follow a progressive onboarding checklist, with improved keyboard navigation and controls across the app.

## Added

### World Builder and Catalog

- Create searchable World Builder projects with style copied from a linked universe and mood board and a workspace for the stages of production.
- Assign agents, models and reasoning effort to concept, modeler, assembler, rigger, animator, director, reviewer and editor roles.
- Preview the concept agent's exact request, generate proposals with descriptions and real-world dimensions, and save selected proposals to Casting, Objects or Environments.
- Review a concept's images and surface maps, queue improvements from structured findings, and revisit or stop runs from the run history.
- Have the modeler agent build an approved concept into a Blender model from its views and passing maps, repair build errors and save the resulting GLB to the catalog.
- Use the Catalog's 3D tab to designate front, side and back views, generate matching views, record dimensions, create candidate depth, normal and cutout maps, and view uploaded GLB models.
- Choose an image-editing backend for maps or generate depth locally with Depth Anything V2; inspect alignment and encoding checks and see candidates or models made from outdated views.
- Offer every configured edit-capable backend and model in Edit image, with the composed request available before submission.

### Film, Music Video and animation

- Render Vivix W1.2 reference-guided clips in Video Gen, Film and Music Video, with render cost estimates.
- Use Vivix A1 audio-driven lip-sync takes in Video Gen and Music Video.
- Open Vivix Avatar Studio to direct a live avatar session and record takes; check live model availability and credit balances in Video Gen and Avatar Studio.
- Use a shared Shot Studio drawer and docked shot controls to audition visual takes, move the source window at the playhead, adjust speed, reverse playback and control clip sound and holds.
- Queue a new still or clip take for one Film shot with a preview of its renderer, prompt and price.
- Request a review of Film and Music Video projects from a review or act agent.
- Transfer rehearsal movement to a character using identity stills through Runway Creative, and track Runway credits in project render spending.
- Choose Draft or Final Vivix cutaway sizes and configure how many render jobs may run in parallel.
- Record continuity warnings when a prop's state stops being accounted for in the middle of a scene.

### Music, learning and insights

- Open the DAW Visualizer to watch Chimera vocalists articulate their parts and record the animation together with the master audio.
- Apply gated reverb independently to Synth parts.
- Check a DAW take for loudness, peaks, stereo correlation, frequency balance and changes across bars.
- Bounce full-length declarative Synth lanes from the server, including sessions that have no browser-compiled score.
- Read aggregate POST engagement, retention, mastery, domain trends and creative feedback in the PortOS Metrics Insights tab.
- Optionally sign in to Stitch, choose a workspace and send a rolling aggregate-only metrics report manually or daily.
- Practice user-authored prompt and answer cards at expanding intervals and track delayed recall.
- Measure the daily POST prompt funnel and feedback verdicts on self-improving output.
- Edit and delete Tribe touchpoints, add a date and note, and recalculate last contact.

### System and productivity

- Choose a primary model tier directly on Code Reviewers and delete saved GitHub secrets from PortOS.
- Use an inline dashboard onboarding checklist, the Daily Focus default layout, and improved grouped navigation and tab loading states.
- Reorder items with single-pointer controls and pan buttons, with larger compact button targets and clearer form error feedback.
- Explain failed CI runs from the developer tools and search the operator script and feature catalogs with synonyms and page or area names.

## Changed

- Redesign the Code Animation Productions index and film workspace around creating a named film and completing its starter workspace, Blender setup and shot sync.
- Navigate between timeline shots without automatically opening Shot Studio, and load the Film editor and 3D stage on demand.
- Preserve played source frames, timing, sound cues and review staleness across Film retiming, shot splits, take replacement and timeline exports.
- Use the shipped economical Gemini Helium tier for unpinned Agy image renders, falling back to the cheapest offered tier if unavailable; expose current model choices and clear retired image-model pins on update.
- Simplify CoS tier advice around successful measured outcomes, preserve the user-selected model evidence, and make task times and dependency state reflect actual eligible runs.
- Continue perpetual drains when checkout cleanup settles, and respect per-app cadence, run windows, dependencies and on-demand schedules.
- Reduce repeated provider and status probes, batch media operations and peer sync, and improve responsiveness of CoS live output, Brain threads, memory graphs, universe graphs and calendar sorting.
- Group sync conflicts by record with recovery of authored fields and clear notices about deleted records and restored settings.
- Improve GitHub Inbox status and automation rules, per-repository secret selection, and the handling of stale Git and reference repository information.
- Page Messages across the mailbox, support approved-draft withdrawal and deletion, and collapse sent drafts.
- Use the synced MortalLoom birth date for goal horizons, Age, death clock, longevity and calendar calculations.
- Improve control contrast, focus restoration, Escape dismissal, accessible status announcements, page titles and isolated error recovery across routed pages and widgets.
- Authenticate the local CoS runner with a shared credential and resolve executable commands from trusted paths; existing custom provider configurations can be repaired in provider settings.
- Require a machine-local grant to run a peer's tasks and keep unverified peer announcements separate from trusted instances.
- Restrict managed-app editor commands to supported choices and make provider endpoint probes reject disallowed destinations and redirects.
- Expand hosted CI coverage for media tools, platform-sensitive jobs and full release validation, and improve test timing reports and release retry handling.
- Let test-quality audits follow each repository's documented testing strategy.

## Fixed

- Make Grok image and video renders work with the unified CLI's tool aliases, preserve its no-tool posture for review and authoring runs, and explain missing media tools.
- Resolve outdated Agy model pins and present actionable provider and Runway rejection messages.
- Preserve film and music-video playback, reverse and speed through edits, previews, export, and review frame sampling.
- Reopen the untouched Synth demo instead of creating another copy, flag missing ducking source tracks and correct timecode rounding.
- Keep new artifact titles and kinds in Music Video version history and subscribe peers to imported projects.
- Restore authored Film, Music Video, Creative Director and Writers Room data from sync conflicts without overwriting current running state or newer making-of work.
- Preserve explicit cleared values, unsaved edits and current selections through refreshed data in Tribe, Digital Twin, MeatSpace and other forms.
- Resolve wikilinks by title, alias and filename across the browser, graph and backlinks.
- Keep Ask answers, goals, Tribe and calendar evidence connected, disclose failed or excluded reads and remove deleted records from retained conversations.
- Remove deleted autobiography stories and stale follow-up prompts from recalled context, and disclose outdated evaluations after story edits.
- Preserve opt-out case history when message accounts are deleted, remove deleted voice profile audit snapshots, and keep personal record content out of operational logs.
- Display failed reads distinctly across Ask, Browser downloads, Jira reports, Stacker News, GSD, GitHub and managed-app status, with visible retry and actionable errors.
- Resolve overlapping repository and task ownership safely, report failed Git operations accurately and recover held checkout cleanup without discarding unmerged work.
- Clear completed Brain catch-up state and keep running agents and completed run details visible in app task histories.
- Hang up stopped terminals and isolate test-runner data and database writes from live installation data.
- Preserve valid model and provider choices, display unavailable assignments, and report quota-burn skips without burying actual burns.
- Fix numeric inputs that rewrite a partially typed value, upload labels, and stale daily briefing and job status displays.

## Removed

- Retired the standalone legacy universe list, CoS Learning read, Mind memory update, review queue list/count/complete/dismiss/bulk-status, calendar discovery and Google sync API endpoints and eye exam position lookup used by old clients.
- Retired the CoS Learning failure predictor and its saved prediction window; tier advice now uses observed outcomes.
- Retired CoS goal-fidelity review on agent completion, its follow-up settings and investigation control; existing review results remain visible and obsolete holds are released.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v8.3.0...v9.0.0
