# Music Video

Music Video Studio (`/music-video`) takes a song from setup and analysis through
art direction, storyboard, proofs, final render and release assets. Start with
a library track or use **Autonomous** to turn a brief into a song and video.

## Project header and steps

An open project has one header: the project picker, the version, spend, and the
next action. **Project actions** (the overflow menu) holds **Rename**, **Project
settings**, **Request review**, **Export project bundle** and, while it is idle,
**Autopilot**. A running or parked autopilot keeps its own header button.

In the step list a finished step is one line, its check mark and name. Steps that
are active, waiting or changed since approval also show their state and a fact.
The docked preview plays the final render; **Final render** keeps its download,
review export and previous-final controls. On **Publish**, build the kit from the
header or the **Release assets** card, which also holds **Copy loudness**. On
**Storyboard**, a video that has shots but no linked board shows a folded **No
storyboard for this video** section, with link and create inside.

## Organize the project library

The library sorts by **Sort**: **Last updated** (the default), **Name** or **Created**. The choice is kept in the page address as `?sort=`; Last updated is left out of it. Each project is one card: a fork collapses under its root with a version switcher, and the card shows the version edited last until you step to another one. Click the picture or the title to open the project (middle-click opens it in a new tab). Under the title, one line gives the version, stage, song, shot and clip counts and spend. The card's **More actions** menu holds Rename, **Review draft** or **Review video** (when there is a draft or final to review), **Open song**, **Open universe**, Fork and Add to thread.

Open **Project settings → Project → Library status** to choose **Complete**,
**In progress**, or **Automatic** (follow the current final render). Marking
a project Complete still requires an attached final render.

Use **Archive project** in the same tab to hide just that version from All,
Completed, In Progress, and the main navigation’s Music Video submenu.
Find it in the library’s **Archive** filter (kept in the page address as `?status=archived`, so a reload keeps it). Choose **Restore to library** to
bring it back with its status intact. **Delete** is available only after
archiving, and still asks for confirmation. Archiving itself keeps the
project, media and progress; it does not cancel running jobs.

A completed project whose Publish kit has a YouTube link offers **Watch** in its library card's **…** menu (opens in a new tab). The summary carries it as `releaseUrl`, which is null unless the link is http or https. The Publish stage still lists every posted platform; Watch is the one primary link.

## Save and restore cuts

A cut is a named copy of the edit: the shots with their timing, prompts and
chosen media, the storyboard rows, lyrics, audio layers, song, composition and
the final it was rendered to. Save one before a large change in **Project
settings → Project → Cuts**. It copies no media and needs no second project.

**Restore** puts the edit back and first saves the one it replaces as
"Before restoring …", so you can return to it the same way. Shots keep their
identity and every take they have now; the cut only decides which take is
chosen. A shot deleted since comes back with its chosen media, and a shot added
since leaves the board. Approvals read as approved again when the restored edit
is the one that was approved. A cut made with another song brings that song
back and analyzes it again.

- Restore waits for production, song generation and lyric alignment to end.
- Stills, clips and audio layers a cut uses count as in use. If you delete one
  anyway, the restore leaves its place empty and says so.
- When the cut's shots differ from the board's, the board stops following the
  storyboard.
- Cuts stay on this machine and are covered by the database backup. Deleting
  the project deletes them.

**Revise song** and **Change track** on the Song step save a cut before they
change the song. **Fork as a new project** is for a second video that goes its
own way, not for a backup.

## Analyze a video reference

In **Board → Analyze reference**, choose a video already in this instance’s media
gallery and select **Analyze locally**. Use the contact sheet, detected hard-cut
ranges, source playback and timestamped audio samples to study the reference.
Cut-to-beat clues appear only when audio analysis finds a reliable beat grid.
A failed cut scan is not a single shot, and dissolves or fleeting inserts may
not have a detected hard cut.

Select one or more ranges and a storyboard panel, optionally add what to borrow,
then choose **Add to panel notes**. Edit the result in the panel’s **Notes** tab.
The reference times do not change the panel’s duration or create shots or
renders. PortOS does not load a model, identify AI provenance, upload the video,
or spend credits.

## Autonomous production

Use **Autonomous** in Music Video Studio to start a run.
The stages are **brief → lyrics → style → song → analyze → produce**. Instrumentals
skip lyrics; the style stage makes a text mood board. The song stage defaults to
Suno and can use Music Designer engines, including Gemini's Create music through the
signed-in PortOS Browser. Production uses the chosen footage
tools or a code renderer. Set tools, model pins and budgets at start, or configure
them explicitly for the `music-video-autopilot` scheduled task. Use **Run Now** to
launch a single run, or set a cron cadence under **Global defaults**. The task takes the
oldest open Brain idea that is not developed into a project yet and links the two; it
leaves an idea alone while the idea card asks whether it already became a project. A run that
fails, is stopped or is canceled gives its idea back, so it shows as open again and a later run
can take it; resuming the run links it again. The task's **Video settings** offer standing grants for selected production approvals or an orchestrator.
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

On the run card, resume to approve a checkpoint, apply edits or retry the
stage that stopped. Checkpoints can pause after lyrics, style or song. The cast
checkpoint uses the production run's Cast & Sets review. A song retake is
explicit. **Stop** parks the run, and **Cancel** ends it. Runs stay on the
install that started them. The lyric reviewer can revise a draft before the
song is submitted. The **Orchestrator** option
delegates checkpoints to the selected model and records its decisions and issues
with the run, within configured revision and spend limits.

**When a step is done.** Steps follow the work, not approvals. Look is done when
the art direction is written and a visual guide is chosen, or every shot has its
picture or clip. Shots is done when the footage and composition are ready and,
once the shot sheet is in use, every shot is marked done. A current final render,
or the **Complete** library status, finishes Song through Final render. Approvals
gate unattended production runs and Autopilot only; the header asks for one while
such a run is stopped on it.

**Project settings > Spend** lists each paid lane's renders, estimated from list
prices. Higgsfield, Google and Vivix bill every submit and cannot always cancel
it (Vivix has no cancel at all), so a render that fails, is canceled or is interrupted by a PortOS restart after the
provider accepted it is still charged.
Those are totalled apart from completed spend ("$4.20 spent · 3 failed renders
billed ($1.05)") at the job's stored estimate. A render that failed before
submit, or a busy-provider attempt that was requeued, is not counted. Past jobs
are not backfilled.

Use **Reviewer** in the Autonomous drawer to give production review its own
tool-free API or CLI provider and optional model. Without a
review pin, production uses the orchestrator's pin when configured, then the
direction pin or the install's active provider. Start and resume validate the
reviewer before advancing. To recover a parked run with an unavailable reviewer,
select a replacement on its run card and resume.

Suno creation requires the signed-in PortOS Browser. Resume after sign-in if the
run parks with `PUBLISH_LOGIN_REQUIRED`. Export waits for generation to finish,
uses Suno's WAV Download UI, verifies the stamped song ID and fully decodes the
file before import. Retrying an export reuses the recorded song IDs and avoids
another Create action or credit charge.

New song-link imports also prefer a verified WAV, even for public tracks. If
the browser cannot export one, PortOS can still import public audio or extract
the public video's audio in its original compressed format. Existing library
takes are reused. An unverified or mismatched song ID stops the import.

While an import runs, the page names its step and offers **Cancel**. Suno can take
several minutes to prepare a WAV. Opening the page may take a minute; any other page
step that hangs ends the browser export after 20 seconds. A private song waits for its turn in the PortOS Browser, a public
one for two minutes at most, and a public link never spends a download unlock. If no
route gives the audio, the message names the step that failed: sign in only when it
says so, otherwise try again or download the WAV on Suno and upload it.

Render placement and peer eligibility follow the
[federated media provider guide](../FEDERATED_MEDIA_PROVIDERS.md#music-video-shot-pools-and-supplied-song-audio).

## Setup and production review

The open project (`GET /api/music-video/:id`) leaves out the review's archived
evidence: `productionReview.reviewedRevisions`, `approvalHistory` and the `inputs` and
`values` each approval keeps for the staleness report and revert. Read the first two
from `GET /api/music-video/:id/review-history`; the stored record keeps all of them,
and no write accepts `productionReview` from the client.

It also leaves out the `prompt` of every take its shot does not use now. Such a take
says `promptOmitted: true`; `prompt: null` still means the take never recorded one.
`GET /api/music-video/:id/scenes/:sceneId/takes` returns one shot's takes in full, and
`GET /api/music-video/:id?view=full` returns every take's prompt.

Analyze the exact master to get the beat and downbeat grids, sections and feature
track. Check lyric placement against the song. Vocal projects require positive,
bounded lyric word times and verification for the current audio and timing
revision. Changing words, times or audio invalidates that basis. Instrumentals
use the explicit instrumental setting. Turning **Show automatic lyric overlays**
off preserves lyric timing for planning and leaves independently authored text
and title cards in place.
Word times a director sets by hand (exact times, nudge or drag) are stored as
`conf: 'manual'`, shown as "Set by hand", and counted as matched. A whole-song
**Align words** keeps them when the line's text and word count are unchanged and
re-times the other words around them; a song revision carries them with their
kept line. Re-aligning one line replaces it, after an inline confirm. Each word
row in the exact-time editor has a Play button that previews the word on the
Setup preview audio.
Lines the sheet check could not hear (too few recognized words) are saved with
`unconfirmed: true`, so they stay on the Time and verify listen list, with Play and
Re-align, across reloads. The check leaves the timing verification as it was, since
it learned nothing about those lines. **Sounds right** clears the mark, as does
editing the line's text, time or words, re-aligning it, or a later check that hears
it. Marking timing verified with lines still unconfirmed asks an inline confirm that
names the count; the director can overrule the check.
MMS_FA requires supported host Python and platform wheels. Intel macOS and
macOS below 14 are refused before the local separation/alignment install.
Manual LRC, SRT or WebVTT import and saved timings remain available.

**AI Plan** cuts shots per analyzed section. On a board that already has shots,
choose **Add to board** or **Replace…**. Replace asks which sections to re-plan
(every section by default) and shows how many shots it will replace: the shots
whose midpoint falls in a chosen section. Their prompts, camera and references
are rewritten, and a shot whose time span is reused keeps its id, takes and
picked media. Locked shots and every shot outside the chosen sections stay as
they are. **Undo** restores the board as it was before the re-plan. Through the
API, `POST /api/music-video/:id/plan` with `mode: "replace"` takes optional
`sectionIndexes`; without them the whole song is re-planned.

**Camera energy** (Art direction planning form, saved on the production draft as `cameraEnergy`): *Follows the song* (default) gives loud sections high-energy moves and chorus hit points a snap. *Restrained* caps the tier at medium, lands hit points on the beat with a medium move at normal speed, replaces a model-proposed snap or high-energy move (noting "softened by the Restrained camera setting" in the shot's camera reason), and drops the review's "no snap move" notes. The planning prompt carries the matching rules. Hand-set cameras on existing shots are never rewritten by the setting.

**Trim to clip** on a shot whose clip is shorter than its span moves the shot's
cut like the End field does: the next shot starts at the new end, so no gap is
left, and a linked storyboard is updated. On a video whose shots follow its
storyboard, a bare `startSec` or `endSec` in `PATCH /api/music-video/:id/scenes/:sceneId`
is refused with 409 `MUSIC_VIDEO_TIMING_VIA_CUT`; use the shot's Start and End
fields (`POST .../scenes/:sceneId/start` and `/end`). **Re-cut to pacing** is
likewise refused on such a video, because its new pieces would share one
storyboard panel; split a shot from the shot editor instead.

**Plan coverage** on the board suggests and checks camera cuts for a range of the
song without changing it: authored cuts are kept, a sung line may carry across a
cut on the fixed soundtrack, and a cut inside a word is a warning that names the
nearest word gap. Each shot's take keeps its alignment to the master, so a
performance never slides. A take's contact sheet places observed marks on the
frame you pick. **Apply to timeline…** rechecks the plan against the board, lists
its start-handle moves and splits, and runs them as ordinary undoable board edits
when you confirm. A split's new shot starts without a clip, so choose its take on
the shot card. It shares the API and panel with Film; see
the [portos-plan-coverage skill](../../.agents/skills/portos-plan-coverage/SKILL.md).

Save the visual guide and art direction before approving the storyboard. Include
the timed choreography and energy plan in motion language, then record action,
staging, camera, transitions and lyric anchors on the corresponding shots. Bind
imported shots to existing Board scenes or explicitly create their scenes.
Imports supply a draft and do not verify timing or confer approval. Catalog-only
Cast & Sets resolves live subject IDs, forms and images. Missing inputs are
reported and changes to the reviewed catalog basis stale approval. Legacy
sources stay as history on conversion.

In a legacy check-in, an accepted image edit or a use-image choice pins that
slot (`image.pinned`: `edit` or `picked`). A rebuilt plan carries the edit
instruction as a key note, so later direction edits leave the slot alone. A
Regenerate with no target skips pinned slots; naming the slot in `keys` or
aiming a note at it re-renders it and clears the pin. The sheet-level
Regenerate confirms how many images it re-renders and keeps.

A check-in with two or more supporting cast members also runs one extra vision
call over their face images (the face sheet, else the cast sheet; at most 12, in
cast order, with the count of any left out reported). Pairs the reviewer says
could be mistaken for the same person get a `lookalike` mismatch on both
images, "Looks like <name>. Re-render one of them or acknowledge.", handled by
the usual Accept anyway and Regenerate. Unknown keys, self-pairs and duplicates
in the reply are dropped. The call runs only in the check-in you start, under
the same reviewer choice, and its exact prompt shows under "Look-alike check"
with a copy button. An acknowledged pair is not raised again until either image
changes; re-rendering one clears the flag on the other.

Creative approvals and feedback resolution use existing authenticated operator
sessions, including delegated agent sessions. Decisions bind the server-derived
audit identity to the exact guide, storyboard or proof revision and require
genuine inspection. An authorized `autoApprove` grant may cover art and
storyboard. It still requires the current review basis and inspection evidence.
Review changes that invalidate that basis require fresh evidence.

Review a continuous proof with its entry and exit against the master and the
saved choreography. Compare actions, camera, readable holds and energy against
the intended beats or words. Watch the proof with audio before acknowledging
playback. Keep approval pending when continuous motion and sound cannot be assessed. A footage pilot has its
own review checkpoint. If the review model does not pass it, watch the pilot
with audio and select **Accept pilot** on the Autopilot card with a note. The
acceptance applies until its review, inputs or media change. Resume the run to
continue with proof review still in effect.

For a performance take, stream-duration parity and temporal lip-sync measure
different things. The take records the actual conditioning audio and its
provenance. Compare continuous performance to that audio at timecoded anchors.

## Composition documents and finishing

**Compose → Document** supports the shipped layered and cel templates, ZIP or
data-directory import, and generated mixed-media compositions. Imports and
regenerations create immutable versions. Generated candidates leave the active
version in place until accepted. Regenerate a single section against the same
style and production basis, or regenerate the document if the treatment, timing
or selected assets change. Save a cut before a large revision; fork only for a
second, separate video. A footage adaptation retains the song, timing, storyboard and
lineage while starting fresh footage conditioning and production.

**Production medium.** Project settings → Project → Production medium picks an
optional handmade surface: None, Stepped or Beat graphic (`productionMedium`).
Stepped asks for no smooth motion or generated lettering in shot prompts and
makes the final render play every other frame twice, except lip-sync shots; the
animatic holds the same frames on the same shots and notes it ("Stepped: the
final holds frames"). Beat graphic keeps lettering for the compositor and cuts
every section on the two-beat loud tier. The shot prompt preview lists the
medium's addition as a "Production medium" chip. Changing it makes the final
render out of date.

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

Excerpts use the song's timeline. Social cuts can use another aspect ratio
when the composition supports it. Finishing applies the current project grade,
film look, timing effects and titles. Sound design mixes beneath the master
at its original level.

A draft excerpt can cover the whole song while shots are unfinished. It holds
the last frame of a clip shorter than its shot, draws a footage shot that has a
still and no clip as its still, and leaves a shot with neither as a gap. The
excerpt card lists each one under the player ("Shot 14 held 1.2 s", "Shot 20
shows its still", "Shot 31 has no picture") with a link to the shot. A final
render still refuses a short clip with `INSUFFICIENT_CLIP_COVERAGE`.

The Board supports repeated still sequences at frame, time or musical intervals
without changing shot length. A paused frame capture includes the active
transition, film look and text shown in preview.

### Authored section lenses

Canvas and Three.js sections can animate lens effects in time with the song.
See the [section lens contract](../internal/music-video-implementation.md#authored-section-lenses)
for authoring options. The Composition document panel shows the latest lens-active frame reported for each previewed
section of the selected document or candidate. Play or scrub the composition
to see settings used on a beat.

Generated Canvas documents render selected Board wipes in both preview and
export. A wipe holds the outgoing shot's final painted frame while the incoming
shot advances. Lyrics and host overlays draw above the combined picture. For
an older Canvas document that skips a selected wipe, use **Update layered engine** in
Document source to keep the authored sections and add wipe rendering.

## Audio layers

Drag panel tabs and dividers to arrange the Editor. **Layout** restores the default
or opens the **Audio editing** preset on wide screens. The browser remembers
the arrangement separately for wide and compact layouts.
Use **Track order** in the Timeline toolbar to move rows up or down. This
changes only the layout for that project in this browser, not shot order or
the audio mix.

Choose a live preview such as **Animatic**, cue the timeline and press **Record**.
Allow microphone access over HTTPS. The picture plays silently until you press
**Stop recording** or reach the end. Listen back, name the take and choose
**Save as new track** to add a WAV at the original playhead position, or
**Discard take** to try again. Unsaved takes stay in the open editor only.

Use **S** to hear one layer in isolation, even a muted one. Press **S** again to
return to the mix. **M** on a layer saves its mute for preview and render.
Solo and the Song and Clip sound monitor buttons affect only live playback.
To switch performances, mute the old layer and unmute the new one.
Removing a layer asks for confirmation. An existing render has a fixed mix.

Keep each spoken line on its own audio layer over the song to replace it
independently. Click a track name to open its controls. **Gain** uses dB
relative to the file, so 0 dB preserves the original level. **Enhance voice**
filters low rumble, compresses peaks and lifts a quiet voice in preview and
future renders. It does not alter the source file or the music. Switch it off
to hear the unprocessed file again.

**Settings → General → Video editing → Audio track limit** defaults to 300
per project on this instance. Film, Music Video and Video Timeline share the
setting. Lowering it leaves existing tracks playable and editable. Raise it
to add, split or duplicate tracks when the project is at the limit.

- **Split at playhead** cuts a layer in two on the playhead. Both halves keep the
  same stored file with complementary in and out points, so they play back to
  back and nothing is copied or re-encoded. A cut closer than 0.1 s to either
  edge is refused.
- **Duplicate** adds a second layer on the same file at the playhead, for a line
  that repeats.
- **Isolate voice** separates the voice in the layer's file from the music and
  noise under it, with the same optional Demucs runtime as **Separate vocals**
  (provisioned on demand, with its progress and a Cancel). It runs only when you
  start it and makes no model call beyond the separation. The layer then plays
  the voice stem, shows "voice only", and keeps its original file so **Use
  original** switches back. The stem lives in the shared separation cache, so a
  second run on the same file is instant.
- Board **Undo** reverses a split or duplicate while the layers are still as the
  edit left them. A later layer change refuses the Undo instead of losing it.

Layers can share one stored file, so a file is deleted only when no layer of any
project names it (removing the last layer using an upload deletes it; the song,
a vocal stem and the shared separation cache are never a layer's to delete). The
project bundle export refuses a project with audio layers, so it needs no
reference counting.

## Check story and continuity

For a narrative, look at the opening without the synopsis. Can a new viewer tell
who is there, what the character wants and why the central image matters? Show
who reaches for a prop before cutting to a hand. Give a transformation a visible
trigger and keep its effects consistent. Put a readable action before a change
of expression. Use **Shot intent** in Treatment to record the starting state,
timed actions and reactions, camera constraints and what would prove the beat.
Apply the direction to the board.

From **Board** or **Produce**, open **Contact sheet** and choose **Compare
continuity**. Pick a reference shot and compare a neighbor or a distant return.
The comparison includes decided and imported shots regardless of the pending
filter. Start with the pictures alone. Compare landmarks at similar angles,
body and prop proportions, contact points, surface state and drawing style.
If the starting image already contradicts the story, fix the layout before
animating it.

**Show direction** reveals the applied intent and selected start frame check.
The intent count measures authored instructions. A shot-sheet checkmark does
not verify the frame. A reaction with no earlier action in the same shot can
be intentional. Check the preceding shot for its cause. **Play cached shots**
opens independent muted previews where available. Check stale warnings.
The comparison never requests a new render or records approval.

Before batching, cut a short test around the hardest interaction. Watch the
actual transition in a continuous proof, first muted and then with the song.
Follow each moving part against a fixed landmark. After trimming, verify
that the cause is still visible before the reaction. Recheck neighboring
cuts and distant returns whenever you replace a take.

## Vivix clips

**Vivix video** is one of the paid clip backends. Cutaway shots render on a
Vivix W1.2 speed, which the project's render settings or the shot picks, and
spend W credits. Performance shots lip-sync to the song on the A1 avatar, which
spends A credits. See [Vivix model options](../VIVIX_MODELS.md) for the two
balances, limits and setup.

## Render shots as one take with Grok

**Render shots as one take** on the board renders 2 to 6 consecutive shots as one clip and files it on every shot with its own in-point. Besides the fal.ai reference-to-video models it offers **Grok**, and a project whose clip backend is Grok defaults to it.

- Grok renders fixed clips of 6, 10 or 15 seconds. The take asks for the shortest one that covers the shots, and a run longer than 15 seconds is refused before queueing with those lengths named; the plan shows the allowed lengths.
- The first shot's frame is the start image. The other shots' frames, then the cast, set and prop sheets, follow as reference images in shot order, up to Grok's 7 references. Any sheets past the limit are counted as left out in the plan; shot frames are never dropped.
- The camera, style and **People in frame** additions come from the same composer as fal takes and appear under **Sent to the model**. Grok gives no price estimate, so the plan shows none.
- It needs Grok enabled in Media Gen Settings.

## Reject a take

**Reject** on a take, **Bad** in its menu, and **Bad** in **Swap** and **Assets**
open six reasons: extra people, wrong face or outfit, wrong direction, talking
mouth, wrong era or look, broken motion. They are optional, save with each press
and stay on the take beside its note. **Restore** clears them.

API: `PATCH /api/music-video/:id/scenes/:sceneId/takes/:takeId` with
`{ status: "rejected", reasons: ["talking-mouth"] }`, or
`PATCH /api/music-video/:id/media-pool/marks` with `{ items, mark: "bad", reasons }`,
which writes them on every take that holds the file.

## House rules

A house rule is one prompt line that holds for every video and film, such as
"Nobody speaks. Mouths stay closed." The list starts empty. It belongs to you,
not to a project, and syncs between your machines.

Every enabled rule that fits the render is added after your own text as one
**House rules** addition. **Read** opens its exact text, which is saved with the
sent prompt. A rule applies to stills, clips or both. A rule with the `silent` tag is
left out of a shot where someone sings or speaks. Your prompt is never changed,
and a rule already written in it is not repeated.

- One render: untick **House rules** under the prompt. The next render has them again.
- One video or film: untick **House rules in this video** on the Board, or **House
  rules in this film** on the Shots panel.

When five rejected or bad takes over two or more videos and films have the same
[reason](#reject-a-take), the Board and the Shots panel suggest one rule with its
text ready. **Add** it, **Edit** the words first, or **Dismiss** it to stop
suggesting a rule for that reason. PortOS only counts here; no model is asked.

**Settings › House Rules** (`/settings/house-rules`) holds the list: switch a rule
on or off, change its text and where it goes, add or delete one, and see how many
takes led to it. **Keep rates** below it show how many of each model's stills and
clips from the last 90 days a shot uses. A picture or clip counts once, even when
several versions of a video hold it. A model with under 20 takes reads "too few".

They go to every new still and clip of a shot: from its card, a batch, **Render
sequence**, a one-take render, **Extend this clip**, and Image Gen or Video Gen
opened from the shot. **Remix** takes the rules out of the old prompt and adds
them as they are now. Refining a take, a one-take prompt you typed yourself,
Creative Director runs and the pictures on Cast & Sets are sent without them.

API: `GET /api/production-rules` lists `{ rules, projectsOff, suggestions }`. `POST` adds
`{ text, appliesTo, tags, enabled }`, `PATCH /:id` changes one and `DELETE /:id`
removes it. `PUT /projects/:kind/:id` with `{ "off": true }` switches the rules off
for one `music-video` or `film`. `POST /suggestions/:reason/dismiss` dismisses a
suggestion. `GET /keep-rates` returns `{ days, minimum, stills, clips, noModel }`. A
render request takes `houseRules: false` in its card, `musicVideo` or `filmShot`
fields.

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

### Repair baseline

When one take has the performance you want but needs one fix, pin it with
**Keep from this take** on its side of **Compare takes**. The pin is
independent of the active take, approvals and which take is newest: later
takes and prompt edits are compared with it until you change it. Film's shot
editor uses the same pin, panel and service.

- **Keep from this take** lists what must survive, one per line (up to 8), and
  **The one fault to change**. A clip can also mark the usable part of the
  take, in seconds from the start of the shot.
- **Next request vs baseline** compares the pinned take's recorded request with
  what the shot's next render would send: prompt sentences, prompt additions,
  references (added, removed, role changed or reordered), model, camera and
  other settings. A field the take never recorded shows **Unknown (not
  recorded)**. A protected detail whose wording was removed or appears fewer
  times is flagged. Wording is text evidence only and never approves a take.
- **In edge**, **Middle** and **Out edge** move the song playhead to the same
  moment of the shot in both takes. With **Handles** on, the previous and next
  cuts' active clips play beside them; at the start or end of the video the
  missing side says so.
- **Check <take>** records, for the take compared with the pin, whether each
  protected detail was kept or lost, and separately whether the fault was
  fixed. A lost detail shows as a regression even when the fault is fixed. For a
  still (Film), **Full image** records a new problem outside the corrected
  region the same way.
- **Make <take> the baseline** is the only way the baseline changes. The pin
  then names the take it replaced, and the panel lists the takes checked
  against it. **Clear pin** leaves the shot with no baseline. If the pinned
  file stops being one of the shot's takes, the panel says so; no other take
  stands in for it.
- Pinning, checking and comparing start no render and change no take,
  selection, approval, grade or script. The take note forwarded to the next
  render is still the newest take's note.

API: `GET /api/music-video/:id/take-repair-pins`,
`PUT /api/music-video/:id/scenes/:sceneId/take-repair-pin` with
`{ baseRevision, pin }` (`pin: null` clears),
`POST .../take-repair-pin/checks` with `{ baseRevision, check }` and
`POST .../take-repair-pin/compare` with `{ proposed, candidateId?, baselineSec?, candidateSec? }`
(read-only: the request diff, check times, neighbors, whether the pinned media
is still a take and the candidate's recorded check). `baseRevision` is the
pin's own revision (null for a shot without one); a stale write answers 409
`TAKE_REPAIR_PIN_CONFLICT`. When `pin.request` has no `prompt`, or says
`promptOmitted: true`, the server uses the prompt stored on that take. Film uses the same bodies under
`/api/writers-room/works/:id/film/take-repair-pins` and
`/api/writers-room/works/:id/film/shots/:shotId/take-repair-pin`.

## People in frame

Image-to-video models add people a shot never asked for. A clip prompt that
PortOS composes (a shot with no typed prompt, or an autonomous run) carries a
labeled **People in frame** addition: "No people appear at any point in the
shot." when the shot has no cast or cameo, otherwise "Only the people in the
opening frame appear. No one new enters the frame." The addition is left out
when the shot's own text or action contract names someone entering, for an
audio-reactive shot, and when the prompt is sent as typed. On the shot card,
untick **People in frame** under **Sent to the model** to leave it out of one
render. A sequence take carries the addition once for the whole take. This
changes the composer only; no shipped prompt template or integrity snapshot
changes.

## Bring in outside footage

One gallery upload files a clip or still on a shot: send `target: { kind: "music-video", projectId, sceneId, use }` to `POST /api/video-gen/upload` or `POST /api/image-gen/upload`, with `origin: { prompt, model, provider, sourceIds, note }` to record what made it. `use` also selects the take. The upload is kept when placing fails, and `placement.error` says why. Media History shows **Made from** with a link to each source. Zip handoffs still import through `handoff/import`.

## Refine a clip

In the shot editor's **Clip** tab, choose **Refine clip** on any saved local
clip take. Pick Gemini Omni (the signed-in PortOS Browser), Kling O3 Pro edit or
fal.ai Seedance 2.5 (billable at 720p). Choose the edit type:

- **Free-form edit** sends your prompt as written.
- **Lighting only** takes what changes, where and when (for example, warm the
  existing light on the far wall while keeping the near face). PortOS adds a
  fixed scope that asks the model to keep identity, action, composition, camera
  path, timing and sound, and to add no cuts, props or cast. These are requests,
  not guarantees, so compare the result before you pick it. A whole-frame
  warmth, exposure or contrast change needs no regeneration: use **Film Look**.

Optionally pick shot or project images from the reference picker; only those are
sent. Gemini takes up to five; Kling up to four and Seedance up to 30, named
`@Image1`, `@Image2`, etc., with the clip as `@Video1`. Kling can keep the source
sound (**Keep the source sound in the result**); Seedance returns a silent clip.

**Preview request** is a dry run: it shows the source and the range sent (every
backend receives the whole file, including its sound), the attachments, the
exact prompt the provider receives, what happens to the sound and the price
(Kling's list price per source second; Seedance and Gemini are unpriced or use
your allowance). Nothing is uploaded or queued. **Queue refinement** sends the
same request with the previewed source revision, so a clip that changed since
the preview is refused. The result is a separate take: the original, its sound
and the timeline selection stay unchanged until you pick a take.

Endpoints: `GET .../scenes/:sceneId/clips/:sourceId/refine` (options),
`POST .../refine/preview` (dry run) and `POST .../refine` (queue, 202). The
body is `{ backend, intent?, prompt | lighting, referenceImages?, includeAudio?,
range?, acceptWholeFile?, acceptUnpriced?, expectedSourceRevision? }`; a body
without `intent` is a free-form edit, as before. Film shares the same contract
([Film](film.md#review-and-generate)).

## Mirror a shot

Tick **Mirror** beside **Reverse** in a shot's **Clip** tab to flip its picture left to
right when the subject faces or moves the wrong way for the cut. The final render,
the shot render cache, proof approval and the editable-cut export all follow the flag,
so toggling it makes them stale. Lyrics, titles and overlays are never flipped. A
footage shot with no clip yet flips its stand-in still, and a card stays as drawn. The
animatic and the **Source clip** preview flip with CSS; **Final look** plays a render
that already carries the flip. A start frame sent to a clip render is the stored,
unflipped picture: the flag applies at playback, to still and clip alike.

## Screen travel

Set **Screen travel** (None, Left to right, Right to left) on a footage shot's **Clip**
tab to say which way the shot travels across the frame: the way the camera, and a
subject it tracks, moves on screen. The clip prompt gains a labelled **Screen travel**
chip; on a mirrored shot it asks for the other way, because the render flips it back.

Every clip take is measured when it is filed: ffmpeg samples it small and grey at six
frames a second, and the shift between samples says whether it travels left, right,
stays still or turns part-way, and when. A locked-off shot reads as still whatever
crosses it, and a clip over 30 seconds is not measured. A take filed before this is
measured when a shot with a setting is opened (`POST /api/video-gen/history/travel`).
When a take travels the other way, it shows an amber note such as **Moves right to
left**: the take in use offers **Mirror** (or **Unmirror**), and a clip that turns
part-way offers **Trim at 2.4 s**, which keeps the part that travels the right way as
a new selected take. The note is advice only and never blocks choosing or rendering
the take. Shots without a setting show nothing new. Screen travel is kept on re-plan,
split pieces and duplicates, and travels with bundles and sync.

## Blender films

Use Blender mode to build and render scripted shots against the song. Music
Video manages the song, Board, reviews and finishing. Edit the workspace source
under `src/`. Film scripts run with the operator's host access in Trusted
local. Use reviewed local source. See the [Blender film authoring contract](../internal/music-video-implementation.md#blender-films)
for script callbacks, code shots, frame boundaries and transition handles. For
the end-to-end authoring workflow, see the [PortOS Music Video Blender skill](../../.agents/skills/portos-music-video-blender/SKILL.md).

Sync validates and mirrors the manifest to one Board scene per shot. Failed
sync preserves the prior edit. Re-sync after changing the shot list, declared
options or frame rate. Iterate with stills, contact sheets and previews. Play
the whole film against the master or assemble a preview cut to review it.
Use current final shots for delivery. Full coverage, creative approvals and
current final renders are required for the final join. Re-rendering a shot or
making it stale invalidates the existing final's basis. Review excerpts can
use current finals or fitted previews.

A final, or a preview at 1080p or above, gets a 1024 MB EEVEE shadow pool unless
the film already set its own. When Blender logs `Shadow buffer full` anyway, the
frames keep rendering without shadows. PortOS records `shadow-pool-overflow` on
that render, which is then out of date: the shot shows **shadows dropped**,
"Render finals (out of date only)" takes it and the final join refuses it until
it is rendered again. If a render at the larger pool still overflows, reduce the
shadow-casting lights or raise the pool in the film's setup.

Blender typography is authored in the film using `song.json` timings. Finishing
applies the grade, supported cut and timed effects, project/camera/shot film
look and the opening title card. An explicit Clean look overrides inheritance.
Use one camera per era: a camera's **Picture style** replaces the project style in its
shots' frame and clip prompts (shown as the "Camera style" chip), and its film look
grades them. Style is for the picture, film look for the grade. Changing a camera's
style marks only that camera's frames stale.
Finished frame cleanup retains the encoded shot videos, stills and cuts. A fork
copies editable source, settings and synced inventory into its own workspace
and renders independently.

## Develop look from a reference

The editor's **Film Look** tab has **Develop look from a reference**, shared with Film. Pick a gallery image, a video frame or a Mood Board item as the reference. Pick a shot still as the take, or choose no footage to plan a capture. Then preview the plan. It measures palettes locally, or uses the vision provider you pick and shows what was sent. It anchors suggestions to surfaces the take shows and lists what a grade cannot do. **Apply** saves only the checked Film Look changes to the whole video or to the playhead shot's override. Unrelated controls, the shot's other settings and the media stay as they were. A plan made before the project last changed is refused. API and adoption steps: [portos-look-development](../../.agents/skills/portos-look-development/SKILL.md).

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

| Workflow | What it does |
| --- | --- |
| Publish kit | Build from the approved final. As mixed is the default. The Web preset targets −14 LUFS and −1.5 dBTP per generated copy, measures the output and preserves the source. Failed or canceled builds retain the previous kit. A final with a cold open is cut on its own clock: captions, chapters, the teaser, the hook vertical, the framed vertical's lyric footer and the thumbnail frames all follow the song's first note, **Song only** runs from it for the song's recorded length (at most 3:00), and the cold open is one thumbnail candidate. A shot moved before the song no longer shapes chapters, hook scoring or thumbnail slots. |
| Cover and thumbnail frame | **Use a frame from the video** steps one frame at a time with the frame stepper: ← and → move one frame, Shift with an arrow one second, at the video's own frame rate. The source is the final render once one exists, or any shot's selected clip (or its still, when it has no clip) while the cut is still being built, so cover art can be chosen before a final. A shot with neither is refused by name. Each taken frame records its source (final render, or shot clip/still) in the kit's `frameSources`. |
| Review export | **Review export** on the final render panel opens the same export review as a Film cut ([Review an exported cut](./film.md#review-an-exported-cut)). Shot action-contract events are placed on the final through the clip trims and speeds it was rendered with, and voice-over lines on the song clock. The button shows how many items are still open. |
| Previous final | A successful rerender keeps the newest earlier final and retires only older ones. The final render panel lists it as **Previous final** with its date. **Use previous final** switches the project back to it, judges it stale against the evidence it was rendered from and keeps the swapped-out final as the new previous. Production cleanup lists it under its own heading, and **Remove previous final** deletes it after a confirm. Variants, upscales and publishing-kit retention are unchanged. |
| Private sharing copy | Prepare and download a local size-limited copy from the final render panel. The full-quality download remains available. |
| Making-of export | Select planning artifacts and explicit rights/attribution, preview the inventory, then download a local ZIP bound to that preview's digest. Changes require a fresh preview. |
| Festival variants | Add a festival to make a copy of the film that names it on the opening title card's extra line and as a credits line. Each renders from the approved edit into its own file and never replaces the final. Publish a current render to YouTube as Unlisted (link-only) for the submission form, or download the file. A changed final or line makes the render and its link out of date. Destinations are pluggable for password-protected screener hosts. |
| Festival packet | Save editable credits, rights declarations and festival notes. An empty field means unknown. The packet assists submission preparation. |

A phone photo or clip records where it was taken. Some drones and action
cameras also record a position track. Finished renders, publishing-kit files
and sharing copies leave that out. When a file still carries it, a filled
draft, a festival upload, a share bucket and a Telegram attachment get a copy
without it; your own file stays as it is. PortOS stops the upload when it
cannot make or check the copy. A copy goes when its browser tab closes, or
after about a day. A share bucket filled by an earlier version keeps the files
it already holds until you replace them: open the bucket in Sharing, then
Settings, then **Check for filming locations**. A project bundle keeps your
phone clips unchanged, with the place in them, unless you choose **Leave out
filming locations** when you export it.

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

The Film Look panel in the full editor also has **Compare look**, which measures a shot's clip or frame against a target still or take (see [Film](./film.md#compare-look)).

## Test this shot first

Before a batch, the Footage section of the Shots stage can render the riskiest beat once as a test of one observable condition. It shares its core (`server/lib/shotTest/`) with Film: the server suggests a shot from the scene's own direction, plans the cheapest route (a still for angle, prop side and starting positions; a clip for motion, reactions and sound), previews price (or unknown), dependents and fallback, and queues only the named shot when **Run test** is pressed. Results are pass, fail, inconclusive or refused, filed from what was watched and linked to a take. A passing production-pilot review, including a director's manual acceptance, is reused rather than retested. Records are machine-local (`data/music-video-shot-tests/`); the adapter is `server/services/musicVideo/shots/shotTests.js`. Endpoints are in the [Music Video skill](../../.agents/skills/portos-music-video/SKILL.md).
