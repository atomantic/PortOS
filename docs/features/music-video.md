# Music Video

Music Video Studio (`/music-video`) takes a song from setup and analysis through
art direction, storyboard, proofs, final render and release assets. Start with
a library track or use **Autonomous** to turn a brief into a song and video.
The [project schema](../../server/lib/musicVideo/musicVideoValidation.js),
[request schemas](../../server/lib/musicVideo/routeValidation/) and
[API router](../../server/routes/musicVideo/index.js) define supported fields and
operations. See [agent API access](../AGENT_API_KEY.md) for session setup.

## Autonomous production

`POST /api/music-video/autonomous` starts a run and returns `202 { project, run }`.
The stages are **brief → lyrics → style → song → analyze → produce**. Instrumentals
skip lyrics; the style stage makes a text mood board. The song stage defaults to
Suno and can use Music Designer engines, including Gemini's Create music through the
signed-in PortOS Browser. Production uses the chosen footage
tools or a code renderer. Set tools, model pins and budgets at start, or configure
them explicitly for the `music-video-autopilot` scheduled task. Use **Run Now** to
launch a single run, or set a cron cadence under **Global defaults**. Its **Video
settings** offer standing grants for selected production approvals or an orchestrator.
Both start off. An operator session (including a delegated agent session), or a
local connection on a password-free install, can save the grant. Clear the
settings and save to revoke it for future runs. Review still requires evidence
for the current revision, and public Suno and social publication require a human.

For a code-first project, Autopilot compiles missing shot directions using the
treatment model pin or the run's direction model, then applies the plan before
storyboard review. The run records the compiler and model used. A blocked plan
parks the run with the unresolved items. Art and storyboard approvals follow
the run's existing review settings.

Before it animates a shot, a production run checks that the shot's plate still
matches the shot. After a frame prompt, camera, place, cast or reference edit, the
run makes one new frame within its generation limit, or stops with the reason. A
clip that finishes out of date also stops the run. It is not rendered again until
you resume. A section a review asked to redo waits for a repaired frame and is
animated from it. If that repair fails, the run stops with the reason.

Use `/:id/autonomous/resume` under the same API prefix to approve a checkpoint,
apply its edits or retry the stage that stopped. Checkpoints can pause after
lyrics, style or song. The cast checkpoint uses the production run's Cast & Sets
review. A song retake is explicit. Stop parks the run, and cancel ends it. Run
state is install-local and does not travel to peers or forks. Provider selection
follows a request pin, then the stage pin, the code-authoring pin (authoring only),
the direction model and the eligible install default. A lyric-review stage can
review and revise a draft before the song is submitted. The **Orchestrator** option
delegates checkpoints to the selected model and records its decisions and issues
with the run, within configured revision and spend limits.

Use **Reviewer** in the Autonomous drawer to give production review its own
tool-free API or CLI provider and optional model (`llmStages.review`). Without a
review pin, production uses the orchestrator's pin when configured, then the
direction pin or the install's active provider. Start and resume validate the
reviewer before advancing. To recover a parked run with an unavailable reviewer,
select a replacement on its run card and resume. Send `llmStages.review: null`
in a resume request to clear the pin and use the fallback again.

Suno creation requires the signed-in PortOS Browser. Resume after sign-in if the
run parks with `PUBLISH_LOGIN_REQUIRED`. Export waits for generation to finish,
uses Suno's WAV Download UI, verifies the stamped song ID and fully decodes the
file before import. Retrying an export reuses the recorded song IDs and avoids
another Create action or credit charge.

New song-link imports also prefer a verified WAV, even for public tracks. If
the browser cannot export one, PortOS can still import public audio or extract
the public video's audio in its original compressed format. Existing library
takes are reused. An unverified or mismatched song ID stops the import.

See the [autonomous and production routes](../../server/routes/musicVideoRuns.js),
[autonomous driver](../../server/services/musicVideo/autonomousService.js),
[Suno adapter](../../server/services/musicVideo/autonomousSuno.js),
[model routing](../../server/services/musicVideo/llmRoute.js) and
[orchestrator review](../../server/services/musicVideo/orchestratorReview.js).
Render placement and peer eligibility follow the
[federated media provider guide](../FEDERATED_MEDIA_PROVIDERS.md#music-video-shot-pools-and-supplied-song-audio).

## Setup and production review

Analyze the exact master to get the beat and downbeat grids, sections and feature
track. Check lyric placement against the song. Vocal projects require positive,
bounded lyric word times and verification for the current audio and timing
revision. Changing words, times or audio invalidates that basis. Instrumentals
use the explicit instrumental setting. Turning **Show automatic lyric overlays**
off preserves lyric timing for planning and leaves independently authored text
and title cards in place. See [local alignment](../../server/services/musicVideo/lyrics/lyricAlign.js)
and [verification](../../server/services/musicVideo/lyrics/lyricVerify.js).
MMS_FA requires supported host Python and platform wheels. Intel macOS and
macOS below 14 are refused before the local separation/alignment install.
Manual LRC, SRT or WebVTT import and saved timings remain available.

Save the visual guide and art direction before approving the storyboard. Include
the timed choreography and energy plan in motion language, then record action,
staging, camera, transitions and lyric anchors on the corresponding shots. Bind
imported shots to existing Board scenes or explicitly create their scenes.
Imports supply a draft and do not verify timing or confer approval. Catalog-only
Cast & Sets resolves live subject IDs, forms and images. Missing inputs are
reported and changes to the reviewed catalog basis stale approval. Legacy
sources stay as history on conversion. See the
[catalog approval schema](../../server/lib/musicVideo/musicVideoCatalogCheckinValidation.js)
and [catalog resolver](../../server/services/musicVideo/catalogCheckin.js).

Creative approvals and feedback resolution use existing authenticated operator
sessions, including delegated agent sessions. Decisions bind the server-derived
audit identity to the exact guide, storyboard or proof revision and require
genuine inspection. An authorized `autoApprove` grant may cover art and
storyboard. It still requires the current review basis and inspection evidence.
Review changes that invalidate that basis require fresh evidence.

Review a continuous proof with its entry and exit against the master and the
saved choreography. Compare actions, camera, readable holds and energy against
the intended beats or words. Human proof review acknowledges playback with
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

For a performance take, stream-duration parity and temporal lip-sync measure
different things. The take records the actual conditioning audio and its
provenance. Compare continuous performance to that audio at timecoded anchors.
Use the [production pilot](../../server/services/musicVideo/productionPilot.js),
[temporal analyzer](../../server/services/musicVideo/temporalPerformance.js)
and [delivery routes](../../server/routes/musicVideoDelivery.js) for the current
proof and excerpt flows.

## Composition documents and finishing

**Compose → Document** supports the shipped layered and cel templates, ZIP or
data-directory import, and generated mixed-media compositions. Imports and
regenerations create immutable versions. Generated candidates leave the active
version in place until accepted. Regenerate a single section against the same
style and production basis, or regenerate the document if the treatment, timing
or selected assets change. Fork before revisions that need an independently
editable original. A footage adaptation retains the song, timing, storyboard and
lineage while starting fresh footage conditioning and production.

Under **Generate & revise → Marks**, upload static SVG artwork or choose the
code provider and model, name a new mark, describe it and select **Author
original mark**. Each project holds up to 24 marks of 64 KiB each. Use paths,
basic shapes, solid fills and transformed groups with a positive viewBox or
explicit dimensions. The panel previews each mark and supports rename and
delete. The section prompt lists mark IDs, names and normalized bounds.
Generating a candidate freezes its mark geometry. Rebuild after editing the
marks to use those edits in a new version. Document ZIPs carry the editable
mark collection to the receiving project.

Add an optional director note of 1–2,000 characters when generating the
composition, regenerating a section or revising event bindings. The authoring
model receives the note and the current render functions for the sections being
revised. Section regeneration leaves neighboring section source intact. Under
**Director notes**, open a previous version from its section's history to preview
its authored code with the project's current media. Accepting a candidate keeps
its note history, including the provider, model, time and parent version.

The [document router](../../server/routes/musicVideoComposition.js) defines
manifest, import, generation, candidate, accept, export and playback endpoints.
[Document staging](../../server/services/musicVideo/documentRender.js) packages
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
Use the [render service](../../server/services/musicVideo/compositionRender.js)
and [shared lyric type](../../server/services/musicVideo/documentTemplates/shared/lyricType.js)
for that behavior.

Preview has an exact seek path and an optional authored complete-frame contract.
The latter needs an explicit declaration and handshake, publishes complete
frames atomically, and retires stale operations before they can paint. The
[playback validator](../../server/services/musicVideo/authoredPreviewPlayback.js)
and [synthetic example](../../server/test/authoredPreviewFixture.js) define the
protocol and eligibility. Use the exact path for fallback and final rendering.

The Board supports repeated still sequences at frame, time or musical intervals
without changing shot length. [Paused footage](../../client/src/components/musicVideo/PreviewVideo.jsx)
presents a decoded sRGB surface for preview and frame capture. The capture uses
the actual preview composition, including active transitions, film look and text.

### Authored section lenses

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
lens bypasses WebGL. Preview and export run the same pass. The Composition
document panel shows the latest lens-active frame reported for each previewed
section of the selected document or candidate. Play or scrub the composition
to see settings used on a beat.

Generated Canvas documents render selected Board wipes in both preview and
export. A wipe holds the outgoing shot's final painted frame while the incoming
shot advances. Lyrics and host overlays draw above the combined picture. For
an older Canvas document that skips a selected wipe, use **Update layered engine** in
Document source to keep the authored sections and add wipe rendering.

## Compare takes

Open **Compare takes** in a shot's **Clip** tab when it has two or more video
takes. The viewer starts with the active take and the most recent challenger.
Both follow the same song playhead. Use the **Handles** control to hear the
song around the cut, and **Go to cut** to return to its first frame. Each side
uses its own take in-point and shows any gaps in frame coverage.

Phones start in **A/B toggle** mode, and wider screens start side by side.
Press **Space** to play or pause, **←** or **→** to step one frame on the song
timeline while paused, **A** or **B** (or **1** or **2**) to focus a take, and
**Esc** to close. **Use this take** changes the shot's active take.

## Refine a clip

In the shot editor's **Clip** tab, choose **Refine clip** on any saved local
clip take. Pick Gemini Omni (the signed-in PortOS Browser) or fal.ai Seedance
2.5 (billable at 720p), write an edit prompt, and optionally pick shot or
project images from the reference picker. PortOS sends the full source file,
not the shot's trimmed/timed window, and only the image references you pick.
Gemini takes up to five; Seedance takes up to 30 and names them `@Image1`,
`@Image2`, etc., with the clip as `@Video1`. The result is a separate take:
the original and timeline selection stay unchanged until you pick a take.

## Blender films

Blender mode shares its authoring and render engine with
[Code Animation Films](../CODE_ANIMATION_PACKAGES.md#film-projects). Music Video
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

Sync validates and mirrors the manifest to one Board scene per shot. Failed
sync preserves the prior edit. Re-sync after changing the shot list, declared
options or frame rate. Iterate with stills, contact sheets and previews. Play
the whole film against the master or assemble a preview cut to review it.
Use current final shots for delivery. Full coverage, creative approvals and
current final renders are required for the final join. Re-rendering a shot or
making it stale invalidates the existing final's basis. Review excerpts can
use current finals or fitted previews.

Blender typography is authored in the film using `song.json` timings. Finishing
applies the grade, supported cut and timed effects, project/camera/shot film
look and the opening title card. An explicit Clean look overrides inheritance.
Finished frame cleanup retains the encoded shot videos, stills and cuts. A fork
copies editable source, settings and synced inventory into its own workspace
and renders independently.

See the [Blender request schemas](../../server/lib/musicVideo/musicVideoBlenderValidation.js),
[shared film router](../../server/routes/filmRoutes.js),
[manifest handling](../../server/services/film/manifest.js),
[driver](../../server/services/film/py/portos_blender_driver.py) and
[final assembly](../../server/services/musicVideo/blender/finalRender.js).

## CRT display finish

Choose **CRT** in the Film look editor for a curved tube display. Apply it as
a shot override to keep the montage and graphic shots on different looks. The
**Display** group exposes these controls.

| Control | Effect |
| --- | --- |
| Phosphor mask | Strength of the repeating RGB pattern |
| Mask type | Aperture grille stripes, slots, or dots |
| Phosphor pitch | Width of one RGB repeat in pixels at 1080p, scaled by frame height at other sizes |
| Scanlines | Darkness between horizontal raster lines |
| Phosphor glow | Bloom from bright pixels, with no lift in unlit areas |
| Screen curvature | Barrel warp across the glass face |
| Screen tint | Color of the emitted light. White preserves source colors. |

Choose **CRT power on** or **CRT power off** in a shot's transition picker.
Power off collapses the raster into a line and dot before black on the cut.
Power on starts from black just before the cut, lights the dot on the cut,
and expands into the shot. Both transitions leave the shot and song timing
in place.

## Review, exports and publishing

| Workflow | Contract |
| --- | --- |
| Publish kit | Build from the approved final. As mixed is the default. The Web preset targets −14 LUFS and −1.5 dBTP per generated copy, measures the output and preserves the source. Failed or canceled builds retain the previous kit. See the [publish routes](../../server/routes/musicVideoPublish.js) and [kit builder](../../server/services/musicVideo/publishKit.js). |
| Private sharing copy | Prepare and download a local size-limited copy from the final render panel. The full-quality download remains available. See the [sharing service](../../server/services/musicVideo/sharingCopy.js). |
| Making-of export | Select planning artifacts and explicit rights/attribution, preview the inventory, then download a local ZIP bound to that preview's digest. Changes require a fresh preview. See the [export service](../../server/services/musicVideo/makingOf.js). |
| Festival variants | Add a festival to make a copy of the film that names it on the opening title card's extra line and as a credits line. Each renders from the approved edit into its own file and never replaces the final. Publish a current render to YouTube as Unlisted (link-only) for the submission form, or download the file. A changed final or line makes the render and its link out of date. Destinations are pluggable for password-protected screener hosts. See the [variant routes](../../server/routes/musicVideoFestivalVariants.js) and [variant service](../../server/services/musicVideo/festivalVariants.js). |
| Festival packet | Save editable credits, rights declarations and festival notes. An empty field means unknown. The packet assists submission preparation. See the [packet routes](../../server/routes/musicVideoFestivalPacket.js) and [packet service](../../server/services/musicVideo/festivalPacket.js). |

Authenticated agents may prepare private drafts and render final files within
the configured authorization, quotas and budgets. The human reviews and
submits public Suno publication or social posts on the destination platform.


### Export an editable rough cut

From **Publish** or **Project settings → Files**, open **Export editable cut
(OTIO)**. Check the local media and review the native clips, baked segments,
gaps, hard cuts and estimated size. Create the package, then download the ZIP.
Export requires FFmpeg and ffprobe and can be canceled while the package builds.
A finished package is available for 30 minutes. Either export panel in the
same browser tab can reconnect to the job. Extract the entire ZIP and
open `content.otio` in an OTIO-capable editor. Keep its sibling `media/`
directory in place, or point the editor there if it asks to relink. The package
uses ZIP64 and includes `export-report.json`.

The timeline contains sequential picture on V1 and one stereo 48 kHz, 24-bit
song master on A1. The song begins after the cold open. The cut uses the Music
Video render's timing, including selected takes, source-take windows and
intercuts, rounded onto the timeline frame grid. Native footage carries the
complete picture stream and its editable handles. Retiming, loops that extend
the source, stills, cards and supported picture treatments bake as individual
H.264 clips with the cut duration. Untimed shots appear in the report. A missing
take can use a local still or a marked gap. The export uses this machine’s files and preserves the project,
takes and source files.

V1 exports wipes, glitches on cuts, beat toggles, and dissolves as hard cuts.
Markers and the report identify those boundaries. The package omits sound
beds, layered audio, shot audio, cold-open audio, composition code, lyric
overlays, camera displays, image treatments, in-shot glitches, film looks and final-render
finishing. Editor support for markers, frame rates and native source codecs
varies. Set the editor's timeline rate to the rate in the export report.

Tested on macOS in **Blender 5.2.3 LTS** with **SPArk Sequencer 0.1.8** and
**OpenTimelineIO 0.18.1**. The Blender VSE import linked the media in a relocated
package and preserved strip boundaries, the source trim, the cold-open audio
offset and picture gaps. SPArk imports the strips and gaps. Consult
`export-report.json` for marker details. Resolve, Premiere Pro and Final Cut Pro
are unverified. See the [SPArk Sequencer extension](https://extensions.blender.org/add-ons/spa-sequencer/)
and the [OTIO specification](https://opentimelineio.readthedocs.io/en/v0.18.1/).
