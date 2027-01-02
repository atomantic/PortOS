# Music Video implementation

See the [Music Video guide](../features/music-video.md) for setup, production review and delivery workflows.

The [project schema](../../server/lib/musicVideo/musicVideoValidation.js),
[request schemas](../../server/lib/musicVideo/routeValidation/) and
[API router](../../server/routes/musicVideo/index.js) define supported fields and
operations. See [agent API access](../AGENT_API_KEY.md) for session setup.

An outside agent drives a footage project stage by stage with the [portos-music-video skill](../../.agents/skills/portos-music-video/SKILL.md), and a Blender film with the [Blender skill](../../.agents/skills/portos-music-video-blender/SKILL.md).

## Cuts

`GET`/`POST /api/music-video/:id/cuts`, `POST /:id/cuts/:cutId/restore` and
`DELETE /:id/cuts/:cutId` keep named copies of the edit in `music_video_cuts`
(`server/services/musicVideo/cuts/`). They are install-local and never enter the
sync payload. A restore is one project mutation: on PostgreSQL the "Before
restoring" row and the new project record commit together. Code that removes
files a project no longer names must also read `listCutEdits()`.

A cut also keeps what was made from its song (analysis, vocal stem, MIDI and
`audioTimingRevisions`), and a restore that changes the song puts it back.

## Removing a range of the song

`POST /:id/audio-timing/remove-range` with `{ startSec, endSec }` takes a range
out of the song and the edit. `preview: true` writes nothing and answers the
changes, `blockers` and a `basis`; sent back, `basis` refuses a changed project
and makes a retry a no-op.

`songCut.js` writes the new file and `rangeRemoval.js` maps the timeline. For a
library track the file becomes a take, and the project's `trackRenderId` names
it. Compare songs with `sameSongSource` (`musicVideoSongSource.js`), never by
`trackId` alone. Each receipt in `audioTimingRevisions` holds `removed` with the
song hashes on both sides, which is how lip-sync takes are followed to the
shorter song (`songMomentNow`). A take that a project or cut names cannot be
deleted from its track.

## Autonomous production

`POST /api/music-video/autonomous` starts a run and returns `202 { project, run }`.

Use `/:id/autonomous/resume` under the same API prefix to approve a checkpoint,
apply its edits or retry the stage that stopped. Checkpoints can pause after
lyrics, style or song. The cast checkpoint uses the production run's Cast & Sets
review. A song retake is explicit. Stop parks the run, and cancel ends it. Run
state is install-local and does not travel to peers or forks. Provider selection
follows a request pin, then the stage pin, the code-authoring pin (authoring only),
the direction model and the eligible install default. A lyric-review stage can
review and revise a draft before the song is submitted.

Set `llmStages.review` to give production review its own provider and model.
Send `llmStages.review: null` in a resume request to clear the pin and use the
fallback again.

See the [autonomous and production routes](../../server/routes/musicVideoRuns.js),
[autonomous driver](../../server/services/musicVideo/autonomous/autonomousService.js),
[Suno adapter](../../server/services/musicVideo/autonomous/autonomousSuno.js),
[model routing](../../server/services/musicVideo/llmRoute.js) and
[orchestrator review](../../server/services/musicVideo/production/orchestratorReview.js).

## Setup and production review

See [local alignment](../../server/services/musicVideo/lyrics/lyricAlign.js)
and [verification](../../server/services/musicVideo/lyrics/lyricVerify.js).

See the
[catalog approval schema](../../server/lib/musicVideo/musicVideoCatalogCheckinValidation.js)
and [catalog resolver](../../server/services/musicVideo/catalogCheckin.js).

Human proof review acknowledges playback with
`watchedWithAudio: true`. A machine proof submits `method: 'machine'`,
`watchedWithAudio: false`, the exact excerpt ID and filename and
`machineEvidence` with `visualReview`, `audioReview` and `limitations`. Record
the energy comparison and timecoded notes with the proof. Keep approval pending
when continuous motion and sound cannot be assessed. A production footage
pilot has its own review checkpoint. When the review model does not pass a
pilot, a reviewer can watch it and select **Accept pilot** on the Autopilot
card, with a note and `watchedWithAudio: true`
(`POST /:id/production-runs/:runId/pilots/:sceneId/accept`, naming the watched
`reviewRunId`). The acceptance releases that pilot until its review, inputs or
media change. Resume the run to continue; the proof approval still applies. See the
[review routes](../../server/routes/musicVideoProductionReview.js),
[review gates](../../server/services/musicVideo/productionReview.js) and
[browser acceptance suite](../../server/routes/musicVideoProductionReview.browser.test.js).

Use the [production pilot](../../server/services/musicVideo/production/productionPilot.js),
[temporal analyzer](../../server/services/musicVideo/temporalPerformance.js)
and [delivery routes](../../server/routes/musicVideoDelivery.js) for the current
proof and excerpt flows.

## Composition documents and finishing

The [document router](../../server/routes/musicVideoComposition.js) defines
manifest, import, generation, candidate, accept, export and playback endpoints.
[Document staging](../../server/services/musicVideo/composition/documentRender.js) packages
`portos-mv.js` (`window.PORTOS_MV`), `song.json` and selected media in a
job-private snapshot. Metadata includes song analysis, render size and timing,
lyric cues, scene layers and selected effects. The
[layered engine](../../server/services/musicVideo/documentTemplates/layered/engine.js)
is the reference for media time mapping, video seeks and visibility. For staged
clips, rate and offset are already applied. Live preview maps original source
bytes using the supplied timing. Apply the mapping once.

Implement the [seek contract](../HTML_COMPOSITIONS.md) on the absolute song
clock. Excerpts seek the corresponding window on that same frame grid. The
renderer captures silent picture and muxes the master beneath it. Document social
cuts can request a different aspect when the composition supports the target
size. The master stays at its original level. Optional sound design mixes
beneath it with a peak limiter. Finishing uses the current project grade, film
look, timing effects and title settings. Steady titles are painted above film
look when a finishing pass follows. Custom engines must declare and implement
selected effects and automatic-lyric visibility as required by the render gate.
Use the [render service](../../server/services/musicVideo/composition/compositionRender.js)
and [shared lyric type](../../server/services/musicVideo/documentTemplates/shared/lyricType.js)
for that behavior.

Preview has an exact seek path and an optional authored complete-frame contract.
The latter needs an explicit declaration and handshake, publishes complete
frames atomically, and retires stale operations before they can paint. The
[playback validator](../../server/services/musicVideo/authoredPreviewPlayback.js)
and [synthetic example](../../server/test/authoredPreviewFixture.js) define the
protocol and eligibility. Use the exact path for fallback and final rendering.

[The page host](../../server/services/htmlComposition/browser.js) fails a render,
with the reason, when a Three.js shader does not compile or the page loses the
graphics context that draws its picture. This covers Music Video documents, code
animations and film shots. A Music Video render first draws the frame again in a
fresh browser after a lost context. A preview shows the reason and keeps running.

[Paused footage](../../client/src/components/musicVideo/PreviewVideo.jsx)
presents a decoded sRGB surface for preview and frame capture. The capture uses
the actual preview composition, including active transitions, film look and text.

## Code behind the shots

`scene.code` is `{ files, run, note }`: relative paths into the project's code
folder (`data/music-video/<id>/code/`), where a name ending in `/` means that
folder. [The shared rules](../../server/lib/musicVideo/musicVideoShotCode.js)
say which paths are allowed and which shots use a file;
[the store](../../server/services/musicVideo/shotCodeStore.js) reads the folder
itself, so an agent may also write files there directly, and refuses symbolic
links. It replaces a file only for a caller that names the revision it saw, and
deletes only what it lists, so hidden files stay. The
[routes](../../server/routes/musicVideoShotCode.js) announce each change as
`music-video:shot-code`.

A shot's code can have versions. `files`, `run` and `note` are those of the one
in use, `version` (`{ id, number, from }`) says which one that is, and
`versions` holds the others. Version 1 has no `version` and names the project's
own files. A fork keeps its files in `shot-versions/<version id>/`, each under
the path of the project file it stands in for.
[The version service](../../server/services/musicVideo/shotCodeVersions.js)
forks, switches and deletes them; the scene PATCH only changes the one in use.

[A render](../../server/services/musicVideo/shotCodeRender.js) runs the command
in [a copy of the code folder](../../server/services/musicVideo/shotCodeStage.js)
with the version's files laid over the project's, one job at a time on the whole
machine. The copy of a version lies at the same path every time and its files
keep their times, so a compiler's cache from an earlier run still fits. Jobs
live in memory and announce themselves as `music-video:shot-code-render`. The
mode, the project's trust, the version and its command are checked when a job is
queued and again when its turn comes. The movie becomes
[the version's one clip](../../server/services/musicVideo/shotCodeClips.js), a
take with `code: { version, files, shared }`. The last two are hashes of what
drew it, which [the listing](../../server/services/musicVideo/shotCodeStamp.js)
compares with the files of now to say that the code `changed`. `codeClip` on the
shot says that the clip it plays was drawn from code. A change to the code never
makes a film render out of date: a shot changes when its clip does.

The field syncs with the project; the files stay on this machine. A new version
copies them, except a footage adaptation. A project bundle with code files is
version 4 and older installs refuse it, so one without them keeps its lower
version. Copies, bundles and a replaced file keep the executable mark of a
script.

A director review with `scope: { type: 'code', sceneId? }` looks at one shot's
code or at all of it. [The scope rules](../../server/lib/projectReview/projectReviewScope.js)
say which runs wait for each other: reviews of different things run side by
side, agents that edit take turns. An accepted `code-replace` finding changes
one passage of one file, only while its text is there exactly once.

Every one of these runs is static, in review and in action mode alike: the agent
reads the code and looks at clips that already exist. The code and `code.run`
can reach any project by upload, sync or bundle, whatever its
`importedCodeInert` mark says, and the agent has a full shell, so its prompt
forbids running them and never offers to. Running stored code would need an
explicit approval of that exact code and a confined runner such as
[the one for Code Animation](../../server/services/codeAnimation/containedWorker.js).

## Authored section lenses

New or regenerated Canvas documents and authored Three.js documents expose
`ctx.lens` each frame. Set its fields from `env.t`, `env.song.beats` or
`env.song.downbeats` to animate on the song clock. Each renderer applies its
lens to the section picture before the host lyric overlay.

| Renderer | Fields |
| --- | --- |
| Canvas 2D | `bloom` (0–2) and `bloomThreshold` (normalized channel intensity, default 0.7). |
| Canvas 2D | `chromatic: { amount, mode, angle, fringeBlur }`. Red and blue shift in opposite directions. `linear` follows `angle` in clockwise degrees from right (default 0). `radial` grows from the center to the edge. `amount` caps at 64 px and `fringeBlur` at 16 px. |
| Canvas 2D | `blockShift: { amount, bands, seed }` wraps horizontal bands by offsets keyed to song frame and seed. `amount` caps at 240 px. `bands` is 1–128 (default 12) and `seed` is an unsigned 32-bit integer (default 0). `rgbSplit` adds a hard horizontal channel offset up to 64 px. |
| Three.js | `focus` (distance or a `THREE.Vector3`), `aperture`, `maxBlur`, `bloom`, `bloomThreshold` (HDR intensity, default 1), `exposure`, `vignette`, `grain`, and `ink` (boolean or `{ color, width, depthThreshold, normalThreshold }`). |

Canvas lens distances are pixels at a 1080px short edge. An untouched Canvas
lens bypasses WebGL. Preview and export run the same pass.

## Blender films

Blender mode shares its authoring and render engine with
[Code Animation Films](CODE_ANIMATION_PACKAGES.md#film-projects). Music Video
owns the song, Board, review and finishing. The workspace owns `src/`, managed
`song.json`, the synced `manifest.json` and generated `renders/`. Only edit
source under `src/`. The [starter film](../../server/services/film/py/starter/film.py)
shows `describe(ctx)`, `build_shot(ctx, shot)` and
`frame(ctx, shot, t, frame)`. Film scripts run with the operator's host access
in Trusted local. Use reviewed local source. Readiness and authorization are
checked by the shared execution configuration.

A shot can use `renderer: 'code'` with a local module exporting
`render(ctx, env)`. Canvas is the default and `space: 'three'` selects a
Three.js shot. A Blender shot can add Canvas `layers` over or under its plate.
These modules draw deterministically from song time in the composition browser
sandbox. A code-only film whose `describe(ctx)` needs no Blender imports can
sync with system Python and render without launching Blender. See the
[code shot and layer examples](../../server/services/film/codeShot.test.js).

Use ordered, nonoverlapping shot ranges on the exact render frame grid.
`ctx.frame_to_seconds(f)` expresses a boundary. Cover the song through its last
frame. A lead-in is contiguous and ends at song time zero. It contributes
picture before the song while Board cold-open settings supply its sound.
`deps` scopes source staleness to a shot. The scanner also follows imports.
Shot handles render outside the main range without lengthening the shot's
video. A dissolve requires outgoing and incoming handles; a beat toggle can
require the incoming handle. Missing required handles block final render.

See the [Blender request schemas](../../server/lib/musicVideo/musicVideoBlenderValidation.js),
[shared film router](../../server/routes/filmRenderEngine.js),
[manifest handling](../../server/services/film/manifest.js),
[driver](../../server/services/film/py/portos_blender_driver.py) and
[final assembly](../../server/services/musicVideo/blender/finalRender.js).

## Review, exports and publishing

- **Publish kit** uses the [publish routes](../../server/routes/musicVideoPublish.js) and [kit builder](../../server/services/musicVideo/publishKit.js).
- **Private sharing copy** uses the [sharing service](../../server/services/musicVideo/sharingCopy.js).
- **Making-of export** uses the [export service](../../server/services/musicVideo/makingOf.js).
- **Festival variants** use the [variant routes](../../server/routes/musicVideoFestivalVariants.js) and [variant service](../../server/services/musicVideo/festivalVariants.js).
- **Festival packet** uses the [packet routes](../../server/routes/musicVideoFestivalPacket.js) and [packet service](../../server/services/musicVideo/festivalPacket.js).
