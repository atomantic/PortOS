# server/services/fableLoom

FableLoom — interactive video narratives. A loom holds ordered episodes; each episode is a
directed graph of scene nodes with intent-triggered transitions. Readers play
an episode through a chat conversation: the play stage matches their free-text
intent to a transition and moves them through the graph until an ending.

| Module | Purpose |
|---|---|
| `records.js` | Sanitizer + CRUD + peer LWW/tombstone merge for looms/episodes/nodes; transitions are addressable one at a time (`addNodeTransition` / `updateNodeTransition` / `deleteNodeTransition`) as well as replaceable as a whole array via the node patch; `attachNodeImage`, `attachNodeVideo`, and `attachNodePlaybackAsset` for media-job hooks. |
| `visualConditioning.js` | Compiles stable scene canon bindings into capability-budgeted prompts, typed reference assets, local character adapters, and durable render provenance. |
| `requestInputs.js` | Captures and verifies portable hashes for authored and canon images and adapters, checked again at queue dispatch. |
| `weave.js` | AI ops via `runStagedLLM`: `generateSeriesPlan` (full arc / plot-point / side-quest scaffold), `generateEpisodeOutline` + `validateEpisodeOutline` + `reviewEpisodeOutline` (log-line beat planning before teleplay expansion), `weaveEpisode` (single-camera-cut graph with automatic cuts and looping decisions), `branchNode` (grow paths), `feedbackEpisode` (apply a conversational sparse patch to one episode), `reviewEpisode` + `reviewSeriesTeleplay` (episode or complete-series critique with deterministic analysis), `playTurn` (reader intent → transition; tapped/automatic paths resolve with NO LLM call), `reformatEpisodeScenes` (rewrite ONE episode's scenes into another format; the loom's format pin lands only once every episode is converted). |
| `editorial.js` | Whole-series AI evaluate-and-remediate pass plus deterministic/AI playthrough review. Preserves episode/scene/path membership and IDs, validates generated outlines, rejects graph regressions, and applies story-aware convergence sources. |
| `editorialAutopilot.js` | User-triggered planning-only mode (plan review before sequential episode outlines, no teleplay/media) and bounded editor/reviewer loop: remediate, exercise every bounded branch variation, judge story quality, then complete, pause on residuals/plateau, fail, or cancel cooperatively. |
| `editorialSelfImprove.js` | Opt-in, budget-gated post-mortem for paused/failed editorial-autopilot runs. Sends only content-free counters to a diagnostic stage and queues a deduplicated, worktree-isolated PortOS CoS task for confident workflow defects. |
| `linkedRecords.js` | `findLinkedUniverse` / `findLinkedSeries`: read a loom's soft-linked record, resolving a deleted one to null while other failures still reject. `findLoomUniverse` / `findLoomUniverseId`: the universe a loom is told in, its own link or else its series' universe. |
| `formats.js` | Scene formats (`prose` / `teleplay`) and the prompt contracts each generative stage renders for them. |
| `hostedSession.js` | Public facade for QR-hosted play sessions: HTTPS readiness preflight, session creation, state updates, and episode switching (#5383). Re-exports `hostedSessionRegistry.js` (lightweight in-memory store, token hashing, revocation, and TTL sweep armed from bootstrap #5660), `hostedSessionPlayback.js` (live voice gate, playback phase machine, and speech-ack contract #13112), and `hostedSessionUtterance.js` (STT -> LLM -> TTS utterance pipeline). |
| `production.js` | Episode batch lifecycle, dependency scheduling, cancellation, resume, and the public production entry point. |
| `productionConditioning.js` | Backend selection and visual conditioning. |
| `productionJobBuilders.js` | Image and video jobs for the shared media queue. |
| `productionPreflight.js` | Episode plans, format and environment diagnostics, and continuity review. |
| `falVideoAutomation.js` | User-triggered, serialized Playwright automation over the persistent PortOS CDP browser: uploads a scene still + the prompt a paid render of the scene gets to fal.ai H3 Max, downloads the finished MP4 into shared video history, and attaches it to the originating scene. |
| `store.js` | PostgreSQL/file backend facade (`fableloom_stories`; collectionStore escape hatch for tests). |
| `exports.js` | Immutable authored snapshots, readiness/approval gates, deterministic portable ZIP packages, an optional static reference player, and bounded persistent export jobs. |
| `staticPlayerFiles.js` | Stable filenames copied into an export's `player/` directory when `includePlayer` is set. |
| `static-player/` | Dependency-free reference player copied into an export when `includePlayer` is set. |
| `exportMedia.js` | Root-confined bounded media reads, metadata-free PNG stills and H.264/AAC MP4 stream copies; no network or generation. |
| `exportVoice.js` | Root-confined reads of one approved voice-reference basename from that profile's source directory. Transcripts, engines and local paths stay out of the package. |
| `db.js` | PostgreSQL leaf I/O. |

Pure graph analysis (validation, BFS layering, prompt rendering) lives in
`server/lib/fableLoom/fableLoomGraph.js`. Federation uses the opt-in per-record
`fableLoom` category, conflict-journal recovery, and scene-media asset manifests.

| `shots.js` | Episode-scoped shot autopilot, reviewable 5–10 second plans, deterministic branch-preserving application and stale-plan protection. |
