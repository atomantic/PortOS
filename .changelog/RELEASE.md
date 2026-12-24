# Release v10.0.0 - From Sketch to Scene

Released: 2026-12-24

## ⚠️ Before you update

- **Check your Chief of Staff schedules.** If you enabled the confidence gate, future runs of task types with a low success rate can resume automatically after the update. Before updating, set **Require approval** on each task type that should still wait. Previously held tasks remain held. The Development Watchdog no longer starts issue claims, so give the app's claim-issue task its own schedule if the watchdog was its only starter.
- **Replace retired jobs you depended on.** Daily Briefing, Brain Review, Goal Check-in, Brain Processing, Project Review, Self-Diagnostics, PortOS Claim Workflow Audit, Brain Parity Sweep and the built-in Jira jobs are removed at startup, including edited copies. Save custom prompts and settings before updating. Recreate prompt-based jobs as custom System Tasks. For script jobs such as Self-Diagnostics and Brain Parity Sweep, stay on v9.0.0 or port their implementations. Edited job-skill prompts are copied into **GitHub Repo Maintenance** and **DataDog Error Monitor**. The update deletes User Action Review and Media Render Research schedules and per-app overrides. Save any custom values you want to keep. The Weekly Digest moves to its own page.
- **Review where work goes.** PR and Issue Watcher schedules are removed, with existing merge queue and approval records carried forward. Outside issue activity stays in the inbox. For maintenance checks previously run through Quota Burn, open the app in **Apps → Quality → Run checks**.
- **Review retired features and data.** Layered Intelligence, the Agent Skills library, GSD planning pages, the old setup guide, the Daily Driver card, and the post-run repository audit are removed. Existing GSD planning files in managed repositories stay in place. Where applicable, saved briefings, job skill files, proposal history, Quota Burn history, Agent Skills files and Daily Driver data stay available for deletion under **Data Manager → Retired feature data**.
- **Find feedback and creative work in their new homes.** Completed agent runs keep their optional thumbs and comments. Review Hub no longer requests a rating for each run or creative draft. Use **Creative Commissions → Ideas** for creative drafts. Existing commission renders stay in their histories. The old pending agent-rating data stays under Retired feature data.
- **Review Brain and Taste changes.** Brain questions replace digests and weekly reviews. Stored digests and reviews stay in Retired feature data, and their memory copies are archived. Agent transcripts no longer produce memory suggestions. Existing memory items and pending approvals stay on the Memory tab. The Taste tab replaces older taste summaries, themes and identity ratings. Stored taste themes and Digital Twin rating data remain until removed through Data Manager.
- **Review creative settings.** An enabled quiet-wake image switch becomes creative play once a day. Existing Daily Synth Sketch commissions become one-tune sketch sets with their schedules, notes and run history. Music Video replaces **Finished outside PortOS** with the current final render or **Complete**.
- **Update scripts and integrations.** Large library lists now return card rows by default. Request `view=full` for full records, and page through gallery and Brain memory results. A file restore runs on the next PortOS start. Restart PortOS manually if the restore response has `restarting: false`, then read `fileRestore.result` in the backup status response. Send a `section` when requesting a Digital Twin taste summary.
- **Update PortOS Metrics consumers for report version 2.** Drop dependencies on `outputs.cosProposals`. For `outputs.cosAgentRuns`, read `produced` and `succeeded` in each window in place of `rated`, `approvalRatePct` and `medianFeedbackHours`. For individual drafts awaiting feedback, use the Ideas feed in place of the old pending commission review list.
- **Review FableLoom integrations.** Omit the production mode field to render from current canon. Requests for the old exact-inputs mode are rejected. Existing stills, clips and render records carry over. The unused voice-drift finding codes and scene metadata are retired. Stories still load and sync.
- To keep a retired feature, fork PortOS, stay on v9.0.0, and use **Update from Fork As-Is**.

## Highlights

- Browse one Ideas feed for Creative Commissions, the Persistent Mind and Brain sketches, then rate them or develop them into projects.
- Take a World Builder project from approved concepts to an assembled Blender scene with rigged characters and props, action beats, lighting and camera direction.
- Edit films and music videos with named cuts, shot comparisons, timeline undo and direct placement of outside stills and clips.

## Added

### Creative projects and media

- Run sketch sets from catalog references or a queue of your own notes, retry unfinished renders from the feed, and develop a sketch into a mood board, track, Catalog idea, Film or Music Video.
- Let the Persistent Mind use an eligible quiet wake for a sketch, an idea connection or a taste question, with a daily limit and local media permission.
- Record choices from creative drafts, music takes, films, sprites, stories, HTML pages and animations in the editable Taste memory.
- Build and review all approved World Builder concepts, reuse models across worlds, and export a directed scene with its set, lighting, cameras and motion.
- Save and restore named Music Video cuts, and remove a span of the song and its edit together.
- Compare Film versions and play only changed shots, merge or remove shots from the timeline, and group renders by project.
- Undo timeline edits and insert stills or clips after the selection while staying in the editor after a render.
- Import and export MIDI in the DAW Synth lane editor, use reference audio and Composer there, and set clip trims, Synth ranges and loop points more directly.
- Keep alternate takes on one track with a rating and note for each take.
- Suggest reusable House Rules from repeated take rejection reasons, and include enabled rules in Film and Music Video prompts.
- Make depth and normal maps from the image menu, and find unused images and clips before deleting them.

### Daily work and administration

- Continue the most recent project from the dashboard and collapse sidebar groups around the areas you use.
- Answer a daily Brain question, search imported conversation text, and open a story or production from a saved idea.
- Start short POST drills in one tap, practice your own material, and revisit due cards with spaced recall checks.
- Review captured items, goal dates and activity since a goal's last check-in.
- Sign in to GitHub, switch accounts and install supported tools from Settings.
- Choose merge-first claim review where available, and deliver an eligible claim swarm as one combined PR.

## Changed

- Simplify Film and Music Video headers, move project actions into menus, and measure manual Music Video progress from completed work.
- Keep a Film soundtrack aligned with shot timing and allow clip volume up to 400%.
- Show Mood Boards as a wall of complete images, and open character and place catalogs on their portraits.
- Install deferred feature runtimes from their own controls and explain when a World Builder role's provider cannot perform the assigned step.
- Install the tagged commit for release-channel updates, use the newest CI-passing commit for automatic main-channel updates, and recheck when running work ends.
- Stage file restores for the next server start and show their outcome after restart.
- Use compact list rows and bounded gallery and memory pages to reduce large library reads.

## Fixed

- Keep unsaved text, lyrics, clips and direction changes when an AI response, render, refresh or save finishes in the background.
- Preserve manually placed cuts, transitions, audio cues, source links and storyboard rows through timing edits, new versions, exports and undo.
- Keep the Film shot list near the top of its panel and mark renders made before the current cut.
- Keep World Builder edits and approved model sources through interrupted or failed builds, and check scene reviews against current renders.
- Show failed media jobs with actionable status, preserve provider and seed information for remixes, and cancel external renders at their source.
- Strip filming locations from shared media exports and offer replacement for older shared files that include them. For a Film or Music Video project bundle you intend to share, select **Leave out filming locations** before downloading it.
- Keep older unread reminders visible across windows, clear completed reminders, and restore focus after phone and keyboard interactions.
- Correct calendar time, sleep and health totals, timed practice, and progress for material that has yet to be practiced.
- Accept full Spotify history imports and preserve valid Voice & Style suggestions when one value is unusable.

## Removed

- **CoS jobs and job skills.** Retire the unused Self-Diagnostics, PortOS Claim Workflow Audit, Brain Parity Sweep and Jira jobs, the user-action-review and media-render-research task types, the Brain Parity schedule, the single-job lookup and the markdown Job Skills editor. [Job changes](https://github.com/atomantic/PortOS/pull/26457)
- **Briefing and legacy schedules.** Retire Daily Briefing, Brain Review, Goal Check-in, Brain Processing and Project Review, along with Briefing pages, alerts and old job configuration fields. [System Task changes](https://github.com/atomantic/PortOS/commit/1102775804)
- **Chief of Staff optional loops.** Remove Layered Intelligence and its proposal metric, Quota Burn and its quota-window scheduler, and the PR and Issue Watcher schedules. [Layered Intelligence](https://github.com/atomantic/PortOS/pull/26229), [Quota Burn](https://github.com/atomantic/PortOS/pull/26216), [Watcher schedules](https://github.com/atomantic/PortOS/pull/26225)
- **Chief of Staff audit and advice.** Remove the per-run repository audit and manual cleanup recheck, the confidence gate and Learning recommendations, and the Development Watchdog's automatic claim dispatch. Custom prompts that used the Learning insights operation should use the Learning summary operation. The Watchdog accepts only `dryRun: true`; use the app's claim-issue task to dispatch claims. [Repository audit](https://github.com/atomantic/PortOS/commit/c136e58f9f), [Learning](https://github.com/atomantic/PortOS/pull/25884), [Development Watchdog](https://github.com/atomantic/PortOS/commit/e2872a11be)
- **Agent feedback and memory automation.** Remove completion-rating prompts, pending rating actions and rating-based metrics, along with transcript memory extraction and its assignment, approval and notification controls. [Agent ratings](https://github.com/atomantic/PortOS/pull/26066), [Memory extraction](https://github.com/atomantic/PortOS/pull/26219)
- **Retired pages and cards.** Remove the Getting Started setup guide, Daily Driver card, GSD planning pages, and Agent Skills library and curator. [Setup guide](https://github.com/atomantic/PortOS/commit/4647528a61), [Daily Driver](https://github.com/atomantic/PortOS/commit/6989a8fa92), [GSD](https://github.com/atomantic/PortOS/pull/26000), [Agent Skills](https://github.com/atomantic/PortOS/pull/26105)
- **Brain and Taste views.** Remove Brain digests and weekly reviews, the old unified Taste write-ups and Taste & Identity Insights tab, and Digital Twin identity ratings and recalculation. [Brain reviews](https://github.com/atomantic/PortOS/commit/76b24352a3), [Taste write-ups](https://github.com/atomantic/PortOS/commit/2d0c93fa09), [Identity ratings](https://github.com/atomantic/PortOS/pull/25969)
- **Creative review and legacy modes.** Remove per-draft Review Hub ratings and old Brain Workbench operations, the quiet-wake local-image switch, the Daily Synth Sketch type, and the Music Video finished-outside flag. [Ideas](https://github.com/atomantic/PortOS/commit/ef6dc22418), [Creative play](https://github.com/atomantic/PortOS/commit/a9410107e6), [Synth Sketch](https://github.com/atomantic/PortOS/commit/d871b86255), [Music Video progress](https://github.com/atomantic/PortOS/pull/26018)
- **FableLoom compatibility.** Remove Repeat exact inputs from production plans and the unused voice-drift comparison and scene field. [Production mode](https://github.com/atomantic/PortOS/commit/26bf3c5844), [Voice drift](https://github.com/atomantic/PortOS/commit/ddff3df8d8)
- **API compatibility.** Remove the maintenance-run resume and step-edit operations, replace default full-record lists and unpaged gallery and memory responses, and replace the immediate file-restore response with staged status. [Maintenance routes](https://github.com/atomantic/PortOS/commit/51086d605d), [List responses](https://github.com/atomantic/PortOS/commit/1b098d47f4), [File restore](https://github.com/atomantic/PortOS/commit/9f9fe2cb30)

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v9.0.0...v10.0.0
