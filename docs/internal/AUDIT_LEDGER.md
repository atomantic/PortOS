# Audit ledger

Structural proposals that were measured and declined, so the same ones are not measured again. Check this file before proposing a structural change.

## Rules

- A row records a proposal that was **measured and declined**, the evidence, and what would re-open it. It is not a ban: re-measure and delete the row when its reason no longer holds.
- Add a row when you measure a structural proposal and decide against it. Do not add rows for bugs (those are issues) or for things nobody measured.
- Keep live-install data, names and paths out of rows (root `AGENTS.md`, Sensitive Data).

## CI and tests

| Proposal | Measured | Why left | Re-open when |
|---|---|---|---|
| Delete the CI impact planner and always run the full plan | 2026-12-02: scoped PR runs 9 jobs, 2.7 min wall; full PR runs 29 jobs, 4.3 min | The planner buys job count, not wall time, and job count matters under the 20-concurrent-job cap | The cap goes away, or scoped and full wall times converge |
| Stop starting browser shards that the test memo fully covers | 2026-12-11: 86 of 193 browser shard jobs ran no tests, about 35 s each, about 5% of all job-seconds; 83 of the 86 first install audio tools because a memo verdict depends on the ffmpeg version. Re-measured 2026-12-19 (`audit:ci`, 22 non-cancelled runs): queue wait p50 rose to **39.0 s** (p90 279.0 s), passing the 30 s re-open threshold | Re-opened 2026-12-19: queue wait p50 crossed 30 s; 3–4 of 7 browser shards still boot and install `ffmpeg` only to run 0 tests; 2026-12-20 the impact job now prunes memo-covered shards (#24522); the two `test-memo: never` OS-jail suites are keyed through the `osJail` tool and the full 7-shard owners rebalanced from a 4.25x to a 1.15x predicted cold skew (#24828) | Close again once no-op browser shards are eliminated, or the median queue wait over at least three days of readings drops well under 30 s |
| Reduce job count to cut queueing | 2026-12-18, 121 runs: queue wait p50 7 s, p90 165-169 s. Re-measured 2026-12-19 (22 non-cancelled runs): queue wait p50 **39.0 s**, p90 **279.0 s** (387 jobs); PR wall p50 350.0 s, p90 782.5 s; push wall p50 348.5 s, p90 508.5 s. Re-measured 2026-12-20 (`npm run audit:ci -- --runs 40`, 31 non-cancelled runs, 663 jobs): queue wait p50 **7 s**, p90 161 s. 2026-12-22: p50 919 s. Each reading is one short window | Declined again 2026-12-20: median queue wait is back well under 30 s, so the 2026-12-19 re-open condition no longer holds | Re-open when the median queue wait over at least three days (readings from three or more separate days, not one `audit:ci` window) passes 30 s under the 20-concurrent-job cap |
| Restore a browser layout test for the shot-card body collapsing under the short-clip notice (#15582) | 2026-12-22 (#25600), macOS, notice moved back inside the body's fieldset: Chrome for Testing 149 lays the body out at 0×0, Google Chrome 159 lays it out in full. CI's client suite launched the runner image's Google Chrome 159 | The guard could not fail on the browser CI and current installs run, so it was retired. The separate fieldset stays, which also keeps older Chrome working | The body collapses again on a current Chrome |
| One shared test fixture for `cosState` mocks | 2026-12-18: at least 10 different mock shapes across the suites | No single shape fits; a shared fake would be a second implementation to maintain | The service gets a stable read interface |
| Drop full runs on push to `main` | 2026-12-04 | They seed the trusted memo that PR runs restore | The memo is seeded another way |
| Trim the checkout (about 11 s per job) | 2026-12-11: tracked tree is 172 MB, almost all source | Nothing large to exclude | A large binary directory is added |
| Speed up the guard suites | 2026-12-04: all three guard runners take 16 s together | Not a cost | - |
| Replace hand-written `vi.mock` factories with shared fakes | 2026-12-04: about 14,000 factories; the failure they could cause appeared in 0 of 448 agent runs | Size cost only | That failure class starts appearing in runs |
| Widen the test memo's static rule to catch under-keyed tests | 2026-12-04 | It would make most tests unmemoizable; the runtime read check (#21599) covers it | - |
| Replace the Babel floating-async guard with Biome `noFloatingPromises` | 2026-12-04: only tried on a toy fixture | Needs a real-tree experiment first | Someone runs that experiment |
| Run the DB suites in the default pregate | 2026-12-11: 11 of the last 120 failed CI runs had DB test failures; 10 were real branch breakages and `pregate -- --full` already runs them | Keep DB suites in the full plan | Re-open when the share passes one in five |
| Rename test fixtures to one suffix | 2026-12-11: about 120 files use six patterns | Path churn without behavior; the audit classifies them | - |
| Split or move the CI-tooling test files to shorten server shards | 2026-12-19 (`audit:ci`, 29 runs): PR wall p50 197 s, p90 275 s; push p50 326 s; queue wait p50 10 s; server shard medians 66 to 94 s (ratio 1.42); slowest file `scripts/ci-test-plan.test.js` 55 s. Re-measured 2026-12-20: PR wall p50 345 s, p90 613 s; push p50 379 s; server shard medians 89, 93, 85 and 135 s (ratio 1.59); slowest file `scripts/ci-test-plan.test.js` 56.5 s; last job to finish in 16 sampled PR runs: server shard 1, client shard 6, browser suite 7, DB tests 2 | Re-measured 2026-12-20 over 29 runs, after #24829, #24934 and #24936 to #24940: PR wall p50 203 s, p90 266 s; push p50 342 s; queue wait p50 7 s, p90 28 s; server shards p50 54 to 80 s (ratio 1.5x); the client shard ratio (p50 4.6x) comes from runs that mostly predate #24934 and is not a finding until re-measured with a dated window. Declined again 2026-12-20: the PR wall had passed 300 s earlier that day, but a server shard is the last job in 1 of 16 runs, so moving the server tooling tests would not shorten the wall | A server shard is the last job to finish in a third of PR runs, or the shard median ratio passes 1.8 |
| Move the browser-shard pre-filter out of the "Plan test impact" job | 2026-12-20: the plan job ran 21 to 60 s in six sampled PR runs and every test job waits for it; its memo restore, audio tool install and shard pruning serve only the browser suites | Browser suites are the last job in 7 of 16 runs and would gain a job start (queue wait p90 161 s); the other runs would gain about 25 s | Plan job median passes 60 s, or browser suites stop being the last job |
| Claim `server/lib` and `client/src/lib` files by feature prefix | 2026-12-20: 683 and 249 unowned files; the existing row declining path-derived ownership stands | The guard's feature roots exclude lib folders on purpose, and it would not change fix attribution (of 102 "unowned" fixes only 24 touched no owned file) | - |
| Reduce dashboard requests on load | 2026-12-20: `/` makes 144 requests, 61 of them API reads, 1.7 MB, against a run median of 52 requests; not flagged for slow settle | One read per widget is the widget contract; no slow read among them | The dashboard is flagged for slow settle, or one widget read measures over 300 ms |

## Server and data

| Proposal | Measured | Why left | Re-open when |
|---|---|---|---|
| Remove over 250 files from the bootstrap static closure by deferring six service imports (#23378) | 2026-12-15: bootstrap 537 → 451, services phase 381 → 250, server entry 1064 → 1050 | The six static closures overlap (278 distinct files), and other entry paths still load shared dependencies. The six edges were deferred. | Measurements identify more startup imports that can move without changing readiness or shutdown |
| Tune server CPU or memory | 2026-12-04: 3.6% busy over a 60 s profile during normal agent activity; heap about 310 MB, no leak | Nothing to fix | A profile shows otherwise |
| Add or drop Postgres indexes | 2026-12-11: 132 tables; no table is a hot spot at live rates; the never-used non-unique indexes total about 20 MB; the vector indexes are unused because a sequential scan is cheaper at a few thousand rows | Index use differs per install and every drop needs a migration | A table passes about 100,000 rows or a query shows up slow |
| Serve the client over HTTP/2 (formerly HTTP/2 or SSE connection limits) | 2026-12-19: about 150 script requests per cold page on HTTP/1.1 before #24225; 14–17 (28–30 with VoiceWidget) after inlining small common chunks | Chunk coalescing (#24225) removes most of the requests without a transport change | A cold page load measured from another tailnet device takes over 2 s in script fetch after chunk coalescing |
| Speed up `GET /api/settings/credentials` | 2026-12-20: 380 to 415 ms per read over four reads (`npm run audit:endpoints`); the read runs the CLI detectors | Only the Credentials and Image Gen settings tabs call it: two settings screens, read once on open | A non-settings page reads it |
| Response compression | 2026-12-03 | The server already brotli-compresses | - |
| Scan for unused API routes by text | 2026-12-02: about 110 hits, all false (clients build paths from base variables) | The allowlist-based sweep (#19522) is the right tool | - |
| Remove the `memory.js` file backend | 2026-12-02 | A faithful fake needs most of its exports; `MEMORY_BACKEND=file` is the documented test backend | - |
| Replace the per-write backup lease | 2026-12-02 | No copy/dump ordering gives an exact snapshot for both creates and deletes; restore and maintenance use the same cut | - |
| Move retired LoRA-training data onto the shared retired-feature registry | 2026-12-11 | The dedicated path adds rename, fingerprint and revalidate steps for adapters that cannot be regenerated | The shared registry gains those safeguards |
| Delete dead settings keys (`privacy.recheck.autoSubmitWebForms`, `apiAccess.sdapi`, `imageGen.expose.a1111`, `voice.tts.kokoro.*`) | 2026-12-04 | Each needs a migration for almost no gain | They get in the way of a real change |
| Merge the job queues (CoS, media queue core, AI runs, Music Video resume) or share an "interrupted on read" helper | 2026-12-03 | Different lifecycles; the helper would be speculative concurrency on regenerable state | - |
| Merge the checkout lifecycle modules | 2026-12-03 | The paths differ in substance; the remote-branch delete paths were unified separately (#21593) | - |
| Send Ask through the hub | 2026-12-03 | Its streaming contract is its own; the concrete gaps were filed separately | - |
| Bring back a per-run model-tier failure predictor for Learning advice (removed in #25530) | 2026-12-22: over 200 graded samples the 3-failure rule scored 0.20 against its 0.8 bar, missed 10 of 12 failures and raised 4 false alarms; the tab displayed the stricter 5-failure rule, which would miss at least as many; no client read the grade | Advice comes from per-tier success rates, with recent failure samples only dropping stale warnings | A predictor scores above 0.8 over 200 graded samples |
| Remove the autofixer daemon | 2026-12-03: never fired in five weeks | A deliberate out-of-process safety net | - |
| Remove the headless-via-runner spawn path | 2026-12-04: 0 runs in 30 days | It gives restart durability for non-TUI CLI providers on other installs | Owner decision |
| Merge the sharing per-kind tables into one descriptor | 2026-12-11 | A parity test already guards drift; merging risks import cycles | A new record kind is added and the edit list hurts |
| Regroup the top-level `server/services` files | 2026-12-04 | Done as far as it pays (#21202) | - |
| Move FableLoom batch, export and fal runners onto Music Video project job runner | 2026-12-11 | That runner addresses jobs by stream job id, which these do not use | - |
| Fix PM2 status read timeouts | 2026-12-11: 31 in six weeks, each during one-minute load averages of 100–900 on 18 cores due to other workloads | Not a PortOS defect | Re-open when one occurs at normal load |
| Log provider content-safety refusals below stderr | 2026-12-11: about 32 in six weeks; no classifier distinguishes refusal from failure | No reliable classification signal | Re-open when a provider reports refusals with a code |
| Move the Qwen3 and Piper speech processes onto `bufferedSpawn` (`server/services/voice/qwen3TtsRuntime.js`, `server/services/voice/tts-piper.js`) | 2026-12-16: both spawn their process directly; Piper loads its helper on demand deliberately | The change would remove few lines and would not touch the lazy load | A second fix lands in either process wrapper |
| Restructure read and write access gating into one table | 2026-12-18: writes are default-deny, reads are declared per mount (`READ_ACCESS_BY_MOUNT`) with an exhaustive guard test; 0 gating slips since #23660 | Already one declaration per mount; the fix-commit count on `hostControlRoutes.js` is new routes being declared, not defects | A read ships ungated |
| Move socket contracts next to their emitters | 2026-12-18: contracts are already split per domain under `server/lib/socketContracts/`; the snapshot file was deleted in #23767 | The remaining churn is one line per new event | - |
| Derive feature-area ownership from paths instead of `featureAreas.js` | 2026-12-18: no consistent path rule maps files to areas (shared `lib`, `services` and `components` directories hold several areas each) | A derived rule would need as many exceptions as the table has rows; coverage gaps are handled in #24210 | Families move into per-area directories (#24214 and successors) |
| Split `server/lib/film/filmLook.js` | 2026-12-18: one cohesive table-and-math module, no fix churn in 10 days | Size alone is not a cost | It starts collecting unrelated helpers |
| Merge Film previz and Music Video previz | 2026-12-18: the shared parts are already shared modules; the rest differs by data model | Nothing duplicated left to merge | - |
| Quiet the development watchdog's "could not inspect app" stderr line | 2026-12-19 (`audit:logs`, 3 days): 51 entries, all from `gh` or `ssh` failing on the host | A real failure that needs the host fixed; quota waits and cancels already log below stderr (`server/services/developmentWatchdog.js`) | The line fires for a handled state |
| Cache or pre-warm the media status endpoints the page walk flagged as slow | 2026-12-19: `/api/video-gen/status` 22 s and `/api/image-gen/setup/flux2-status` 11.7 s in the walk; read alone 0.1 to 5 s (first read) and under 0.2 s after | The walk's own load caused the long reads; the first-read cost is paid once per cache window | A read alone stays over 3 s on repeat |
| Merge the idea stores (Brain ideas, Catalog ideas, IdeaLoom lists, Workbench drafts) | 2026-12-19: four stores with different fields and lifecycles; no shared consumer | A merge needs a migration for no shared reader; promotion into a project is filed instead | Two stores gain the same consumer |
| One status vocabulary across Music Video, Film and Creative Director | 2026-12-19: three status sets, each read by its own stage logic | A rename is a migration in three suites; one pure mapper serves the only cross-suite reader (the dashboard widget) | A second cross-suite reader needs the same mapping |

## Process

| Proposal | Measured | Why left | Re-open when |
|---|---|---|---|
| Reduce the registry-file tax on feature PRs | 2026-12-03 and 2026-12-11: about 74% of feature PRs touch no registry file; median 0, p90 1 | Not a real tax | The share passes one in two |
| Shrink the "Local Review Before Opening the PR" prompt section | 2026-12-11: 21 KB in 8 of 42 prompts, 2-3 lifecycle fixes in 30 days | Stable and rarely wrong | It starts causing failed runs |
| Server-owned CI wait from PR open | 2026-12-04: run slots idle 82% of the time; 15% of PRs need a post-PR fix | A blocking watch costs no tokens; a handoff path exists for measured backlog | Run slots become the bottleneck |
| Stop the churn in `scripts/setup-image-video.sh` and `taskPromptDefaults/integrity.snapshot.json` | 2026-12-04 | Hash-pinned dependency refreshes and per-prompt versioning, both deliberate | - |
| Prune path pins in `server/lib/importScoping.test.js` | 2026-12-04 | Edits follow file moves; the value of each pin could not be judged quickly | Someone audits the pins one by one |
| Agent runs blocked | 2026-12-11: 17 of 58 runs in three days; 8 traced to a prompt sentence fixed by `6819621b00`, remainder deliberate handoffs | No additional process defect measured | Re-open when an unexplained blocker recurs |
| Shrink the instruction files | 2026-12-18: root `AGENTS.md` is 12,652 of 16,384 bytes; nested files are under their 6 KiB budget | Within budget | A file passes 90% of its budget |
| Remove unused dependencies or scripts | 2026-12-18: none found in the three manifests; no unreferenced file under `scripts/` | Nothing to remove | - |

## Client

| Proposal | Measured | Why left | Re-open when |
|---|---|---|---|
| Replace hand-rolled loaders (`setLoading(true)` in about 150 files) | 2026-12-04 | The files read had stale-response guards a regex cannot see; a count is not evidence here | A fix class traces to them |
| Split the Film page chunk | Declined on size 2026-12-20; re-open condition met and done 2026-12-22 (#25545): library closure 2,822 KB raw / 774 KB brotli to 852 / 243; editor 2,075 / 593 with 3D off | `FilmWorkspace` and `PrevizCanvas` load lazily, pinned by `viteChunkGroups.test.js`; splitting `FilmPrevizPanel` too is left (saves 18 KB raw) | `/film` script load is measured as a cost again |
| Unify the `role="switch"` buttons in Music Video and Storyboards with `ui/ToggleChip` | 2026-12-11 | A different affordance | - |
| Share `SourcePill` between its two users | 2026-12-04 | They close over different tooltip tables | - |
| Unify `q` and `search` query parameters | 2026-12-11: 13 route files against 5; client name settled 2026-12-19 | Client list pages use `q` through `ui/SearchField` (#24203); the five server routes that still take `search` are unchanged | Rename those five server routes when next touched |
| Prune `client/dist/assets` | 2026-12-11 | Deliberate retention by `scripts/publish-client-build.js` | - |
| Merge the CoS status colour tables | 2026-12-11 | Each describes a different entity (agent, task, run, session) | - |
| Rewrite `useCosPageData.js` / `useCosSocketSync.js` | 2026-12-11 | Settled since the #18643 rework; no read-order fix since 2026-12-03 | New read-order fixes appear |
| Replace per-tab stale-response counters with `useLatestRequest` | 2026-12-11 | Guards are present and the rule is in `client/src/AGENTS.md` | - |
| Split the icons chunk; remove dead CSS; remove orphan modules | 2026-12-04 | One 23 KB chunk; scans came back clean | - |
| Unify client copies of peer outbound and category gate | 2026-12-11 | Compared with server functions; no drift because `syncEnabled` derives from category map | - |
| Stop Instances handlers re-reading after `updatePeer` (22 sites) | 2026-12-11 | Re-read refreshes sync status, costs little and guards stale responses | - |
| Restructure provider and model hooks (`useProviderModels`, `useTaskModelPins`, `useReviewerModelOptions`) | 2026-12-11 | Fixes follow new provider capabilities, not structural faults | - |
| Undo after delete, app-wide | 2026-12-18 | Deletes federate as tombstones; an undo needs a design for un-tombstoning across machines | A federation design for restore exists |
| A generic bulk-select primitive | 2026-12-18: the existing multi-select lists differ in selection scope (page, query, collection) and actions | A shared primitive would be mostly options | Three lists share one selection scope |
| A density toggle in settings | 2026-12-18: themes already carry a density property | A second control for the same value | - |
| Adopt the Dock layout on more pages | 2026-12-18: no hand-rolled splitters outside the Dock | Nothing duplicated to replace | A page adds its own splitter |

## Music Video

| Proposal | Measured | Why left | Re-open when |
|---|---|---|---|
| Store storyboard rows once instead of scene plus draft row | 2026-12-04: 4 drift fixes in 7 weeks, 28 readers, approval hashes include the row | Migration risk outweighs it | Drift fixes continue |
| Remove the code-rendered style or the manual production gates | 2026-12-04 | Existing projects render through them; the gates are documented as deliberate | Owner decision |
| Remove the cinema DCP export | 2026-12-19: about 410 source lines and 450 test lines; needs one exact DCP-o-matic version; no saved DCP export on the audited install | The owner's brief for this audit ruled out removing features; the card is folded by default instead | The owner asks for it, or the pinned toolchain version is no longer obtainable |
| Retire Creative Director | 2026-12-19: about 13k source lines in 65 files; coupled to Writers Room live direction, the pipeline video bridge, commissions and collections; no project created on the audited install since September | Feature removal is outside this audit's brief, and the coupling makes it a multi-suite change | The owner asks for it |
| Collapse the Music Video run engines (autopilot scheduler, autonomous runs, production runs, auto-review, orchestrator review) | 2026-12-19: each layer hands to the next and all were used in December on the audited install | Layered, not duplicated | Two layers gain the same responsibility |
| A cross-sheet check that flags Cast & Sets images showing the same person | 2026-12-19: inspection is per image (`server/services/musicVideo/cast/castAndSetsInspection.js`); no reported look-alike failure. Re-opened 2026-12-20: a production in early December rendered seven shots in which a supporting character was indistinguishable from the lead, traced to the two cast sheets after the clips were made | Re-opened and fixed by #24713: one extra vision call per user-started check-in with two or more cast members, flagging look-alike pairs through the existing mismatch and acknowledge path | Close again if the check flags pairs nobody re-renders or acknowledges across a month of check-ins |
| A per-beat look on the linked storyboard | 2026-12-19: storyboard beats have no look field; cameras already carry a per-group rule and film look | A camera picture style covers the two-era case without a new federated storyboard field | A look must change inside one camera's shots |
| Classify provider content refusals in the media queue | 2026-12-19: the existing row stands; the requeue and lane-hold issues classify only transient, auth and tool-missing failures | Still no reliable refusal signal | A provider reports refusals with a code |
| Move footage excerpts onto the shot-segment path | 2026-12-19: footage excerpts re-plan the whole song; composed excerpts already cut from shot segments | Behaviour parity is unchecked and footage mode is the minority (2 projects on the audited install) | Footage excerpt time becomes a complaint, or concat mode is retired |
| A compressed preview copy of the song master for Music Video players | 2026-12-20: players use `/data/music/<master>` with byte ranges and `preload="none"` or `"metadata"`; the one `preload="auto"` (take compare) is fixed in #24723 | No transfer measurement shows a stall | A scrub or first play over the tailnet measures over 2 s on a WAV master |
| Regroup the remaining root-level Music Video client components | 2026-12-20: after the 16 single-owner files moved (#24718), the other root files are each imported from several stages | A move would lengthen imports without a single owner | A family has more imports inside it than importers outside it |
| Move Music Video review history into its own table | 2026-12-20: of twelve recent projects the largest record is 5.2 MB, 3.9 MB of it `productionReview` (2.9 MB `reviewedRevisions`); #24738 took the history out of the open-project read instead (`GET /:id/review-history` on demand) | The read cost is gone without a schema change; the write still rewrites the whole record | The stored record passes 8 MB or a project write is measured over 250 ms |
| Move the Music Video publish and promo family (`publishKit*`, `promotionPlan*`, `makingOf*`, `socialCuts`, `coverArt*`, `coverFonts`, `youtubeThumbnail*`) into its own folder | 2026-12-20: 23 top-level files with their tests; 31 import edges inside the family against 38 edges from importers outside it (the earlier count was 23 inside against 62 outside, with a wider family); `requireProject.js` and the shared cover and style helpers are used well beyond it | Declined in #24719: the family is cross-cutting, so a move would mostly lengthen import paths in the importers that stay behind. The composition and document family moved instead, where inside edges outnumbered outside importers | Re-open when inside edges exceed outside importers |
| Split `SceneCard.jsx` | 2026-12-20: 423 lines, 20 state hooks, no effects; seven fix commits in three days, each 1 to 26 lines wiring a different feature | The churn comes from the card being the hub every shot feature passes through; its logic already lives in helper modules | A fix needs to change two unrelated state groups together |
| One shared hook for "clear the job when it finishes" | 2026-12-20: six listeners compared (Film stills, live render panel, storyboard scene card, Image Gen queue, scene render lifecycle, Writers Room queue) | No three share the same rules (events, id fields, what cancel means); only the early-terminal buffer is common and is filed separately | Three listeners converge on one rule set |
| Drop `audioAnalysis` from the open-project read | 2026-12-20: `GET /api/music-video/:id` is 739 KiB after #24738, 280 KiB of it `audioAnalysis` and 283 KiB `scenes` | The Editor waveform and beat tools read it on every stage; responses are compressed | The open read measures over 300 ms on the tailnet |
| Clear a shot's song span when it moves before the song | 2026-12-20 | Turning the cold open back off uses the span to restore the shot; readers filter with `timedSongScenes` instead | - |

## Film

| Proposal | Measured | Why left | Re-open when |
|---|---|---|---|
| Autonomous or production runs for Film | 2026-12-20: Music Video has unattended runs; Film has stills and clips batches with previews, estimates, retry and cancel | The batches cover "render everything"; an unattended run adds a consent and spend-limit design that Film does not have yet | The owner asks for unattended Film runs |
| Look-alike cast check, camera picture styles, social cuts and Making Of for Film | 2026-12-20: compared with Music Video capability by capability; 2026-12-21: #25113 added camera setups as generation direction only | Film's cast is Writers Room and Catalog characters with sheets, its camera setups direct prompts but carry no picture style or grade, a second prepared cut covers other aspect ratios, and the Development panel holds planning files | A filmmaker hits a look-alike failure, or asks for one of them |
| Split the old FilmBoard file further | 2026-12-20: 722 lines after #24720 (was 1,074); remaining weight is the panel list and take handlers | Done enough; the file was renamed to `FilmWorkspace.jsx` (#25034), not split | It passes 900 lines again |
| A parity test between client and server Film script helpers | 2026-12-20: `client/src/lib/filmScript.js` is a named re-export of `server/lib/film/filmScript.js` with no logic | Nothing is mirrored by hand | A client copy of a helper appears |

## Media

| Proposal | Measured | Why left | Re-open when |
|---|---|---|---|
| A "same seed" option for Image Gen batches | 2026-12-20 | Identical outputs are never wanted from a batch; the batch steps the seed | - |
