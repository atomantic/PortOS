# Film implementation

Maintainer map for the Film editor. The user-facing behavior is in [features/film.md](../features/film.md); this page says where a film's state lives, how it is saved, and where each seam is. Music Video has its own map in [music-video-implementation.md](music-video-implementation.md).

## Where a film's state lives

- **Script and shots.** A film is a Writers Room draft. The screenplay text is the draft body at `works/<workId>/drafts/<draftVersionId>.md`. Shot, chapter, sound and take markers are read from that text by `server/lib/film/filmScript.js`: `[[SHOT <id> <seconds>s | note]]`, `[[CHAPTER <id> | title]]`, `[[SOUND …]]`, and `[[TAKE <file> | label | approved|rejected]]`. A take may only name a gallery media file. No second script is stored.
- **Draft slots.** Soundtrack, finishing (the Film Look and each shot's own look) and previz (3D blocking) are per-draft slots kept on the draft version in the work manifest. Each slot has its own `revision`. Previz also records the draft's `contentHash`, so blocking saved against an older body is rejected.
- **Client slot saves.** `client/src/components/film/useDraftSlotSave.js` is the one save loop for all three slots. Edits made during a save coalesce into the next save, which is sent with the revision the previous save returned. The hooks `useFilmSoundtrack.js` (`soundtrack`), `useFilmFinishing.js` (`finishing`) and `useFilmPreviz.js` (`previz`) wrap it.
- **Script edits that change settings.** `client/src/components/film/undo/useFilmBodyEdits.js` keeps the setting fields an edit changed on its undo entry, as `settings: { finishing, soundtrack, blocking }`. `finishing` and `soundtrack` are `{ [id]: { before, after } }` (`undo/settingChanges.js`), which each slot hook's `restoreFields(changes, 'undo' | 'redo')` applies field by field, so a later change by hand stays. `undo/useUnsavedSettings.js` lists the edits whose script is not saved yet, each with the text it left. Finishing and sound save at once, so `revertUnsavedSettings(saved)` takes them back when the unsaved script is dropped, except for edits the script of `saved` already has (a save whose answer was lost), and drops the settings made by hand for a shot that only the unsaved script has. `saved` is the work as read from the server. **Discard** reads it first when the script changed elsewhere. If that read fails, only the recorded edits are taken back.
- **Keep both and shot settings.** The server copies a version with its settings. `separateSettings(saved)` (`beforeKeep`) refuses while a setting waits for **Retry**, because the copy would lack it. After the copy is made and its text is saved, `afterKeep` gives the new version any setting it lacks, and the editor moves there. Only then are the older version, and a version another tab made active, cleaned. Keep this order: a failure on the way then leaves settings too many on an older version, where **Remove them** is offered, and never too few. `editStored(version, edit)` on the finishing and soundtrack hooks' `versions` saves to a version that is not open, and a failed save is tried once more on a fresh read. A version that is not open gives back an edit only when it still has every field as the edit left it or as the open version has it (`hasEdit`), so a fade removed there stays out.
- **Blocking and script edits.** `blocking` is `{ splits: [{ fromId, toId, ratio }] }` and waits until its script is saved and no other save of the script is due; `undo/blockingSplits.js` then makes or takes back the splits.
- **Undo of settings alone.** The same list holds each change of finishing made by hand, as `{ visit, settings: { finishing, film } }` with no script text; `film` is `{ before, after }` for the film look, frame and camera setups. `useFilmFinishing` calls `onRecord` once per commit. Code that changes finishing as part of a script edit uses `patchShotWithScript`, `splitShot` or another call that only returns the changes, and passes them as the script edit's `settings`; `patchShot` there would list the change twice. Steps of the same fields within a second join. Such an entry ignores the script, so it survives Save, and is stepped over once `canRestore` finds that none of its fields still has the recorded value, or when none of its shots is in the script. When a step changed the camera setups and the shots' cameras, and the setups cannot be restored, the shots' cameras stay too. A 409 on finishing drops these entries, and so does opening another version (`visit` counts those), except the one **Keep both** makes. **Remove them** drops the entries of the removed shots, and deleting a take's file drops those that name the file. The Undo button in a script edit's message reverses only that edit, so while newer changes are on the list it says to undo those first.

## Save and conflict rules

`server/services/writersRoom/local.js` owns every write. All writes to one work run through `queueWorkWrite`, so overlapping saves are serialized.

- **Body saves** check the active draft id and `contentHash` against the base the client edited. A mismatch throws `DRAFT_CONFLICT` (HTTP 409).
- **Pending text.** Peer sync merges a draft's row before it downloads the draft's file. `readActiveDraftText` compares the file with the row's `contentHash`; while they differ, body writes throw `DRAFT_TEXT_PENDING` (HTTP 409) or return `{ status: 'text-pending' }`, and `onceDraftTextArrives` retries a take or sprint in memory. `getWorkForEditor` adds `activeDraftTextPending: true` and reports the hash of the text it sends. Restoring a draft from Sync conflicts writes without this check.
- **Slot saves** (`saveDraftSoundtrack`, `saveDraftFinishing`, `saveDraftPreviz`) compare `baseRevision` with the stored slot revision and throw a 409 when they differ. Previz also compares `baseContentHash`. A 409 drops the edit and calls the hook's `onConflict`, so the caller can adopt the revision that won.
- Routes: `PUT /api/writers-room/works/:id/versions/:draftId/{soundtrack,finishing,previz}` in `server/routes/film/filmWork.js` (mounted by `server/routes/writersRoom.js`).

## Change events

- `announceWorkChanged` in `server/services/writersRoom/workManifest.js` emits `work-changed` with `{ workId, draftId, part }`, where `part` includes `body`, `soundtrack`, `finishing`, `previz`, `ingredients` and `meta`. It is emitted only after the manifest is durable. `drafts.js` also emits `work-changed` with `part: 'take-skipped'` (and `draftId: null`) when a film take is not filed.
- `server/services/writersRoomEvents.js` is the bus. `server/services/socket/simpleBridges.js` forwards `work-changed` as `writers-room:work-changed`.
- `film-development` (`{ workId, artifactId }`) is emitted by `server/services/writersRoom/filmDevelopment.js` when a development library changes.
- `film-cuts` (`{ workId }`) is emitted by `server/services/videoTimeline/local.js` when a Video Timeline project sourced from a film is created, and bridged as `writers-room:film-cuts`.
- Every screenplay edit helper is a pure function in `server/lib/film/filmScript.js`. `client/src/lib/filmScript.js` re-exports them by name, so a new helper is added on the server and re-exported, never copied.
- `client/src/components/film/useFilmWorkSync.js` merges the event into the open film. A slot the user is editing is not overwritten.

## Renders, stills and voices (2026-12-19/20)

- **Ingredients.** `GET|PATCH /api/writers-room/works/:id/film/ingredients` in `server/routes/film/filmWork.js` lists or rates clips and frames. The inventory in `server/services/writersRoom/film/ingredients.js` joins saved takes, credits, the poster, the film’s media collection, Catalog media linked with the work role `film-ingredients`, recorded renders and retained job results. The editor derives usage from the open draft. `filmIngredientRatings` stores a sparse filename-to-rating map on the work. A Film bundle restores those ratings for media it carries.
- **Take filing.** `server/services/film/filmTakeHook.js` is a second writer of the script. When an Image Gen or Video Gen job tagged `params.filmShot` completes, it appends a `[[TAKE <file> | Still <n> · <model>]]` or `[[TAKE <file> | Clip <n> · <model>]]` note through `editDescendantDraftBody`, then `work-changed` announces it. `useFilmWorkSync.js` replays the added note onto unsaved text. The client tags renders from `FilmShotPrompt.jsx` (shot prompt panel).
- **Stills batch.** `server/services/writersRoom/filmStills.js` queues one still per shot without a picture. Routes: `GET|POST /api/writers-room/works/:id/film/stills` plus `cancel-queued`, `retry-failed` and `preview`. Client: `FilmStillsBatch.jsx` with `useFilmShotJobs.js`.
- **Clips batch.** `server/services/writersRoom/filmClips.js` queues one clip per shot with an approved still and no clip, on a lane and model the director chooses. It shares `filmShotJobs.js` (list, cancel-queued, retry-failed) with stills. Routes: `GET|POST /api/writers-room/works/:id/film/clips` plus `cancel-queued`, `retry-failed` and `preview`. Client: `FilmClipsBatch.jsx` and `FilmBatchQueue.jsx` with `useFilmShotJobs.js`. **From storyboard** (`FilmStoryboardPicks.jsx`) files a Writers Room scene picture as a `Storyboard` take.
- **Motion-reference takes.** `server/services/writersRoom/film/referenceTake.js` sends a take's motion and identity stills through Runway Creative, outside the media queue. `server/services/runwayCreative/motionReference.js` builds the call from the live model, tool and estimator schemas. `film/referenceRuns.js` writes each run before its paid call, so an interrupted run becomes `unknown` and is never replayed. Shot tests submit the same request with `reference`.
- **Soundtrack takes.** `server/lib/film/soundtrack/takes.js` owns switching and is shared with the editor. A track's own audio fields describe the take that plays, and `takes` holds the others. Anything that lists a soundtrack's files uses `trackFilenames`. `POST /api/writers-room/works/:id/film/voice-read` speaks one line into the audio library and binds nothing. `GET .../film/elevenlabs` and `POST .../film/elevenlabs/read` do the same with the operator's ElevenLabs key (`server/services/writersRoom/film/elevenLabs.js`); the key stays in the private key store. Runway audio is one durable candidate per draft (`server/services/writersRoom/film/audioCueGeneration.js`). Its `attach` action adds a cue, or a take when `trackKey` names a track. Provider audio is decoded and published by `server/services/pipeline/generatedAudioImport.js`.
- **Follow shots.** `server/lib/film/soundtrack/followShots.js` lays a track's saved pieces along the current shots (pure, shared with the editor). `server/services/writersRoom/film/followShotsBuild.js` builds that layout into one `film-follow-<hash>.wav` in the music folder, named from the source and the layout. The name is never saved with the draft: rehearsal (`POST .../versions/:draftId/soundtrack/follow-shots`, read by `useFollowShots.js`) and `resolveFilmCut` both ask for it. Built files are left out of the audio library, peer sync and the Film bundle, and are removed after three days without use unless a Video Timeline still names them.
- **Voice lines.** `server/services/writersRoom/filmVoiceLines.js` speaks the saved lines with each speaker's local voice and binds one WAV stem as the Dialogue track. Route: `POST /api/writers-room/works/:id/versions/:draftId/soundtrack/voice-lines`. Client: `VoiceLines` in `FilmSoundtrackPanel.jsx`, reading the soundtrack slot's `voices`.
- **Finishing fields.** The finishing slot also holds `frame` (the film's aspect and height; `server/lib/film/filmFrame.js`) and, per shot, `prompt` (the shot panel's visual prompt) plus the clip sound and clip start. They save through `PUT .../versions/:draftId/finishing` and `useFilmFinishing.js`, with the shot fields edited in `FilmShotPrompt.jsx`. `PATCH` on the same path changes only the sent fields (for agents and scripts), merged by the page's `applyShotPatch` (`server/lib/film/shotFinishing.js`).

## Cut handoff to the Video Timeline

- Route: `POST /api/writers-room/works/:id/film-chapter-cut`, handled by `createFilmChapterCut` in `server/services/writersRoom/filmChapterCut.js`.
- `filmChapterCutPlan` turns the saved screenplay (or one chapter) into timeline lanes. The Film Look and each shot's look are re-timed to cut time by `cutFinishing`. Fades, dissolves with sufficient source footage, wipes and glitches render in MP4. Wipes use the shared Music Video filters before concatenation. The beat toggle stays preview-only.
- The lanes are resolved with `resolveTimeline` and probed for take length. Then `createProject` in `server/services/videoTimeline/local.js` creates the editable Video Timeline. Nothing is uploaded or published.
- Cuts made: `GET /api/writers-room/works/:id/film-cuts` (`listFilmCuts` in `filmChapterCut.js`) lists the Video Timeline projects whose `source.kind` is `film` for this work, newest first. Each row has `projectId`, `name`, `chapterId`, `draftId`, `contentHash`, the soundtrack and finishing revisions it was cut from when recorded, timestamps, and `lastRender` (`historyId`, `at`) from the newest Media History entry for that project.
- Placements and attachments: every entry of the three lanes has a `placementId`, and an overlay or audio track can carry `attachment: { parentId, offsetSec }`. `resolveAttachments` in `server/lib/video/videoTimelineAttachments.js` compares the video lane before and after an edit and recomputes the attached `startSec`; the editor runs it in `useAttachmentEdits.js` for every edit, the server in `server/services/videoTimeline/placements.js` for every save. `startSec` stays the one time the preview and the render read, and the cut hash leaves both fields out.
- Compatibility: `schemaVersion` stays 2, because an older build still plays the saved `startSec`. Its next save drops the links and keeps the times. A read never mints ids; the first save of a lane does. `PATCH /api/video-timeline/projects/:id` with `supportsAttachments: true` says that the caller round-trips attachments. Without it, replacing overlays or audio that has attachments (or sending `clips`) answers `409 SCHEMA_TOO_NEW`. A save of `segments` alone moves the attached entries, or answers `409 ATTACHMENT_CONFLICT` when one would lose its clip or leave the timeline.
- Updating a cut (`updateFilmChapterCut`): a shot's `placementId` is `shot-<shot ID>`, so attachments find it again; a shot without an ID of its own is matched by its take. `filmCutAttachments.js` pins what has no shot left and returns it in `detached`.
- **Fit music to cut.** `server/lib/musicFitPlan.js` (pure) picks the beat pairs, and `server/services/videoTimeline/musicFit.js` reads the saved cut and source for it. `POST /api/video-timeline/projects/:id/music-fit/plan` writes nothing. `.../music-fit/apply` plans again, refuses a changed plan id with 409 `MUSIC_FIT_STALE`, and publishes `music-fit-<title>-<ms>-<hash>.wav` by rename after checking its length, the source hash and the cut once more. The same recipe reuses its file. `renderFitRecipe` writes the same bytes again from the recipe in the WAV's comment tag. The join curve is `qsin` for unrelated sides and `tri` when both sides play the same recording, because `qsin` would add up to 3 dB there. `server/lib/musicFitJoin.js` holds the gains and ranges that the editor's audition shares with the render, and `server/lib/ffmpeg/audioSplice.js` is the splice shared with Music Video's range removal. The editor adopts the file with one `updateLanes` call.
- Editable export: `POST /api/writers-room/works/:id/film-otio-export` (same body as the cut) is handled by `streamFilmOtioExport` in `server/services/writersRoom/filmOtioExport.js`. It shares `resolveFilmCut` with the cut, builds the timeline with `buildOtioTimeline` (`server/lib/video/otioExport.js`, also used by the Music Video export), and streams a ZIP64 of `timeline.otio` and `media/`. A retimed, reversed or mirrored shot is first baked to its own file with the cut's graph (`buildFfmpegArgs`, one segment) and Music Video's OTIO `encode`. There is no job: baking and refusals happen before the first byte.

## Edit-first Film adoption

`GET /api/video-timeline/projects/:id/film-adoption` previews exact cut counts
and a revision; `POST` requires that revision. The timeline write queue and one
backup publication lease cover owner creation and a source-only raw JSON write.
The deterministic owner/draft IDs allow retry after a committed owner but failed
timeline link; an occupied or deleted owner is a conflict, not a replacement.
An adopted source is independent and never re-prepared from screenplay. Its
original raw lane data, cut hash, history ids and Media Publish records are
unchanged.

The Film library links the local owner to `/film/:workId/cut/:projectId`, where
the existing editor checks the binding. Legacy timeline routes remain. Reserved
edit-first owner IDs do not federate; both the draft and the timeline are within
local backup admission. Portable Film bundle export refuses edit-first owners
until the cut model and media dependencies can be included. Promotion of
Creative Director's future outputs and retirement of the standalone gallery
are separate work.

## Suggested edits in the Video Timeline

A proposal is data for one exact cut. `server/lib/video/timelineProposalValidation.js`
is its contract: a reason and up to 40 `move`, `trim`, `split`, `volume` and
`fades` operations, every object strict. An operation names a clip by its place
in the cut the request was made from and by that clip's fingerprint. The place
never shifts with earlier operations, and after a split the operation must also
name the `first` or `second` part. A new operation kind needs the schema, a rule
in `timelineProposal.js`, a line in the prompt and one in `timelineProposalDiff.js`.
Replacing a take is left out on purpose: a lane stores only a clip id, so the
server cannot tell which other clips are takes of the same shot.

The candidate comes from the editor's own rules in `videoTimelineEdits.js`, which
the client model re-exports. Where the editor pulls a value into range, a proposal
is refused. `settleProposedLanes` then moves attached overlays and sounds with
`resolveAttachments`, as the save does, and refuses a candidate that would need a
choice about one of them. The candidate is not stored, only its hash: each read
builds it again and compares the project's `updatedAt`, the hash of all lanes and
the candidate hash. A difference makes the proposal stale, and nothing rebases it.

`proposalStore.js` keeps the drafts in `data/video-timeline-proposals/`, apart
from `video-projects.json`, so peers and older builds see no new field. Accepting
goes through `updateProject` with the proposal's own revision. The page does it
inside its write queue (`applySuggestedEdits` in `useTimelineProjectData.js`),
refuses while an edit is unsaved and records one undo entry.

## Client entry points

- `client/src/pages/Film.jsx` is the route. It hosts the library and the editor.
- `client/src/components/film/` holds the editor parts: `FilmWorkspace.jsx`, `FilmScriptEditor.jsx`, `FilmShotEditor.jsx`, `FilmShotsPanel.jsx`, `FilmStagePanel.jsx`, `FilmShotPrompt.jsx`, `FilmStillsBatch.jsx`, `FilmClipsBatch.jsx`, `FilmStoryboardPicks.jsx`, `FilmSoundtrackPanel.jsx`, `FilmLookStudioPanel.jsx`, `FilmPrevizPanel.jsx`, `FilmChapters.jsx`, and the development panel.
- Playback clock: `useFilmPlayback.js`. Shared dock layout: `filmDockLayout.js`.
