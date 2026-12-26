---
name: portos-music-video
description: Drive a footage Music Video (plan, stills, review, Cast & Sets, clips, draft excerpt, approve, render) through the PortOS API. Invoke when an outside agent or terminal session makes or advances a Music Video project without the UI. For a Blender film use portos-music-video-blender.
---

# Making a footage Music Video through the API

Call every endpoint with `node scripts/portos-api.js` (see [portos-api](../portos-api/SKILL.md)). `:id` is the project id and `:sceneId` a shot's id. Read `GET /api/music-video/:id` after a step to see the board. A take its shot does not use has `promptOmitted: true` there; read its prompt at `GET /api/music-video/:id/scenes/:sceneId/takes`, or every prompt with `?view=full`. Provider calls spend quota, so run each stage only when asked.

A new control explains itself on the page; edit the guide only when the order of work, what syncs, or a hidden limit changes.

## House rules

Read the house rules first; add a rule here instead of in your own notes.

- **Read.** `GET /api/production-rules` returns `{ rules, projectsOff, suggestions }`. Each enabled rule is added after the shot's own prompt as one `house-rules` entry in `promptAdditions`, so do not repeat it in a prompt. A rule tagged `silent` stays out of shots where someone sings or speaks.
- **Add or change.** `POST /api/production-rules` with `{"text":"Nobody speaks. Mouths stay closed.","appliesTo":"still|clip|both","tags":["silent"]}`, `PATCH /api/production-rules/:id` with `text`, `appliesTo`, `tags` or `enabled`. A rule reaches every later video and film, so write one line that holds for all of them; a fact about one shot belongs in its prompt or the continuity ledger.
- **Leave out.** `"houseRules": false` in one `.../frame`, `.../clip`, `.../sequence-takes` or `.../sequence-coverage/render` body (the `musicVideo` fields of `/api/image-gen`, `/api/video-gen` and a clip's `extend`), or `PUT /api/production-rules/projects/music-video/:id` with `{"off":true}` for the whole video.
- **Say why.** When you reject a take (`PATCH /api/music-video/:id/scenes/:sceneId/takes/:takeId` with `{"status":"rejected","reasons":[...]}`) or mark one bad, send its `reasons`: `extra-people`, `wrong-face-or-outfit`, `wrong-direction`, `talking-mouth`, `wrong-era-or-look` or `broken-motion`. Five takes with one reason over two projects suggest a rule; adding or dismissing it is the operator's choice.
- `GET /api/production-rules/keep-rates` shows how many of each model's stills and clips the operator used in the last 90 days.

## Stage order

1. **Plan.** `POST /api/music-video` creates the project, `POST /api/music-video/:id/analyze` reads the song, `POST /api/music-video/:id/plan` tiles it into timed shots. `productionReview.draft.cameraEnergy` (`match-song` default, `restrained`) keeps snap and high-energy camera moves out of the plan.
   `POST /api/music-video/autonomous` runs the whole path from a brief, with checkpoints you resume at `POST /api/music-video/:id/autonomous/resume`.
2. **Stills.** `POST /api/music-video/:id/scenes/:sceneId/frame` queues one shot's still. Edit prompts first with `PATCH /api/music-video/:id/scenes/:sceneId`.
3. **Review.** `GET /api/music-video/:id/production-review/readiness` names what blocks approval. Record notes with `POST /api/music-video/:id/production-review/feedback`. The archived review history is not in `GET /api/music-video/:id`; read it at `GET /api/music-video/:id/review-history`.
4. **Cast & Sets.** `POST /api/music-video/:id/cast-and-sets` starts the check-in, `GET` reads it, `POST /api/music-video/:id/cast-and-sets/approve` accepts it.
5. **Clips.** `POST /api/music-video/:id/scenes/:sceneId/clip` queues a shot's clip. Outside the board, `POST /api/video-gen` takes JSON with `sourceImageFile` (a gallery image name).
5a. **Refine a clip.** `GET /api/music-video/:id/scenes/:sceneId/clips/:sourceId/refine` lists models and offered images. `POST .../refine/preview` with `{"backend":"gemini","prompt":"..."}` or `{"backend":"fal-kling-o3","intent":"lighting","lighting":{"change":"...","where":"...","when":"..."}}` is a dry run (no upload, no queue) showing the exact sent prompt, attachments, sound and price. Submit the same body plus `"expectedSourceRevision"` from the preview to `POST .../refine` (202) only when asked; the take lands unselected. See [Refine a clip](../../../docs/features/music-video.md#refine-a-clip).
5b. **Test the riskiest shot first.** `POST /api/music-video/:id/shot-tests/suggest` names the shot whose own words show the most risk (a handoff, a required angle, a reaction). `POST .../shot-tests/preview` with `{"sceneId","condition","window"?,"constraints"?,"requirements"?,"route"?,"tier"?,"model"?,"productionModel"?,"batchSceneIds"?}` returns the plan (route `still` or `clip` and why, price or unknown, dependents, fallback, rehearsal vs production model, a reusable current result or the production pilot's own passing review) and queues nothing. `POST .../shot-tests` (same body) queues only that shot's still or clip. `POST .../shot-tests/:testId/record` with `{"coverage":"final-pose|still|clip","media":"<take assetId>","observations":[{"requirementId","result":"met|violated|unseen"}]}` files pass, fail or inconclusive; motion, reaction and audio need `coverage:"clip"`, and a finished job proves nothing. `refused:true` records a provider refusal separately. `GET .../shot-tests` lists tests with `current`, `stale` and the shot's pilot review record. A pilot review (including a director's manual acceptance) stays the authority for a shot it judged; changed direction, prompts, references, style, video settings, model or length make a test stale, renames and takes do not. The Footage section of the Shots stage shows the same plan and result.
5c. **Bring in outside footage.** One call uploads a clip or still made outside PortOS, adds it to a shot and, with `"use":true`, selects it:

   ```bash
   node scripts/portos-api.js upload /api/video-gen/upload clip.mp4 \
     '{"origin":{"prompt":"<exact prompt>","model":"<model id>","provider":"<slug>","sourceIds":["<media id or image file>"],"note":""},"target":{"kind":"music-video","projectId":"<id>","sceneId":"<sceneId>","use":true}}'
   ```

   A still goes to `/api/image-gen/upload`. State the prompt and model that made the file; leave out what you do not know. The answer is the saved media item with `take` and `placement`. When `placement.placed` is false the file is already saved: read `placement.error` and do not upload it again. A zip handoff still goes through `POST /api/music-video/:id/handoff/import`.
5d. **Draw a shot from code.** When you draw a shot with a program, store that program with the project: PortOS keeps it, in versions, and draws the shot from it. Put files in the project's code folder with one call each (any type), or copy a folder to `data/music-video/<id>/code/` on this machine:

   ```bash
   node scripts/portos-api.js upload /api/music-video/<id>/shot-code/files shot.py '{"path":"scenes/s3/shot.py"}'
   node scripts/portos-api.js PATCH /api/music-video/<id>/scenes/<sceneId> \
     '{"code":{"files":["scenes/s3/"],"run":"python scenes/s3/shot.py {out}","note":"Seed 7"}}'
   node scripts/portos-api.js POST /api/music-video/<id>/scenes/<sceneId>/code/render '{"run":"python scenes/s3/shot.py {out}"}'
   ```

   `files` are paths in that folder, and one ending in `/` is a whole folder. A part of `code` you leave out stays as it is; `"code":null` clears it. Name only the shot's own files: a file no shot names is shared by all shots. Leave out rendered pictures, caches and installed packages.

   `run` is a shell command that runs in a copy of the code folder: `{out}` is the movie it has to write, and `{start}` and `{end}` are the shot's seconds in the song. Print lines such as `12/39` to show how far it is. `POST .../scenes/:sceneId/code/render` with the stored command as `run` queues it and puts the movie on the shot; do not upload the clip yourself. `GET .../shot-code?sceneId=` has the job under `jobs` (`status`, `progress`, `error`) and under `changed` the versions whose code changed after their clip was drawn, `GET .../shot-code/jobs/:jobId/log` what the command printed, and `POST .../shot-code/jobs/:jobId/cancel` stops it.

   Fork before you try something: `POST .../scenes/:sceneId/code/versions` gives the shot a new version with its own copies of the files, under `shot-versions/<version id>/`, and puts it in use. `POST .../code/versions/:versionId/files` with `{"path"}` copies a shared file into it, `POST .../code/versions/:versionId/use` goes back to another version with its clip (`v1` is the first), and `DELETE .../code/versions/:versionId` deletes one with its files and clip. Each version keeps only its newest clip.

   `GET /api/music-video/:id/shot-code` lists the files (`?sceneId=` only one shot's, with its `code`), `GET .../shot-code/file?path=` reads one, and `PUT .../shot-code/file` with `{path, content, baseRevision}` edits one. To replace a file, here or with an upload, send the `revision` you read as `baseRevision`: a file that changed since, or one that exists when you send none, answers `409 MUSIC_VIDEO_CODE_CHANGED`. `DELETE .../shot-code?path=` removes a file, or the listed files of a folder ending in `/`. When the user asks for a critique of the code, `POST /api/project-reviews/music-video/:id` with `{"mode":"review","scope":{"type":"code","sceneId":"..."}}` has the user's default agent review it; without `sceneId` it reviews all code. That agent reads the code and looks at the finished clips. It never runs the code, and with `"mode":"action"` it changes files in new versions and names the shots to draw again.
6. **Draft excerpt.** `POST /api/music-video/:id/excerpt` renders a cheap song window to check timing and look before the full render. A later excerpt of the same window, frame and fade replaces an earlier one of that cut unless it is the production proof or prototype, has review notes, or a review still names it.
7. **Approve (unattended runs only).** A production run or autopilot needs the current approvals: `POST /api/music-video/:id/production-review/approve` after readiness is clear. Renders you start yourself need none, and approvals do not finish any step. Final public posting stays with the human.
8. **Render.** `POST /api/music-video/:id/render` joins the clips with the song; no approval is needed for this call. `GET /api/music-video/:id/render` reports its state. To check the final against its shot actions and voice-over cues, follow [portos-review-cut](../portos-review-cut/SKILL.md). Do not concatenate the shots yourself and upload that file as the final: a gallery upload with no shot target is not attached to the project. A successful final render replaces older final copies. Re-rendering a shot keeps its earlier clips and stills.
9. **Jobs.** `GET /api/music-video/:id/active-jobs` and `GET /api/media-jobs` list work in flight. `POST /api/media-jobs/:id/cancel` stops one.

To match a reference frame's lighting and color on the video or one shot (Develop look), follow [portos-look-development](../portos-look-development/SKILL.md).

## Cuts

Save a cut before a large edit; do not fork to keep a backup.

- `POST /api/music-video/:id/cuts` with `{"label":"...","note":"..."}` (`note` optional) saves the current edit. `GET` lists saved cuts, newest first.
- `POST /api/music-video/:id/cuts/:cutId/restore` puts one back. The edit it replaces is saved first and returned as `before`. Shots keep their ids and every take. `missing` names media deleted since the cut, and `analysisError` means the song needs `POST /api/music-video/:id/analyze`. A `409 MUSIC_VIDEO_CUT_BUSY` means production, song generation or lyric alignment is running.
- `DELETE /api/music-video/:id/cuts/:cutId` deletes one; do it only when asked.
- `POST /api/music-video/:id/audio-timing/remove-range` with `{"startSec":n,"endSec":n,"preview":true}` answers what removing that part of the song would change (`shots`, `lines`, `layers`, `newTakes`, `blockers`) and a `basis`. Send the same range with `basis` instead of `preview` to remove it and close the gap; an `endSec` at the song's end trims the tail. The previous edit is saved first (`cut` in the answer). Do not move the shots, lyrics or layers yourself.
- `POST /api/music-video/:id/song-revision/track` changes the song on this project and saves a cut of the previous edit (`cut` in the answer).

## Continuity ledger

Record a physical fact once and carry it across shots. The ledger is shared with Film and Creative Director; read, bind, override and review work the same way, with `:kind` `music-video` and `:id` the project id (see the [Film skill's continuity section](../portos-film/SKILL.md#continuity-ledger) for the full field list).

- **Read.** `GET /api/continuity/music-video/:id` (`?shotId=` for one shot's effective bindings, plus `rangeIssues`); `GET .../shots/:sceneId` for the labelled chips a render adds.
- **Author.** `POST .../entities` (`side` `anatomical` keeps a character's own side through reverse angles; `status:"suggested"` keeps a proposal out of prompts and audits until accepted).
- **Bind and override.** `PUT .../shots/:sceneId/bindings/:entityId` with `{range,fromSeconds,muted,override}`; an override or mute is an exception for that shot only.
- **Review.** `PUT .../shots/:sceneId/settings` opts future clips into a keyframe audit on the operator's request; `GET /api/continuity/assets/:assetId` returns the report and `factsChanged`.

Music Video has no draft versions: a `draftId` is refused.

## Other endpoints and refusals

- **Re-plan.** `POST /api/music-video/:id/plan` with `mode:"replace"` takes optional `sectionIndexes`; without them the whole song is re-planned. Locked shots stay.
- **Shot timing.** On a video whose shots follow its storyboard, a bare `startSec`/`endSec` in `PATCH /api/music-video/:id/scenes/:sceneId` answers `409 MUSIC_VIDEO_TIMING_VIA_CUT`. Use `POST .../scenes/:sceneId/start` and `/end`.
- **Final render.** A clip shorter than its shot is refused with `INSUFFICIENT_CLIP_COVERAGE`; draft excerpts hold or skip it.
- **Suno.** A run parked on `PUBLISH_LOGIN_REQUIRED` needs the operator to sign in to the PortOS Browser, then resume.
- **Refine refusal.** A clip changed since the preview answers `409 CLIP_REFINEMENT_SOURCE_STALE`.
- **Screen travel.** `POST /api/video-gen/history/travel` measures takes filed before measuring existed.
- **Repair pins.** `GET /api/music-video/:id/take-repair-pins`, `PUT .../scenes/:sceneId/take-repair-pin` with `{baseRevision, pin}` (`pin:null` clears), `POST .../take-repair-pin/checks` with `{baseRevision, check}` and `POST .../take-repair-pin/compare` with `{proposed, candidateId?, baselineSec?, candidateSec?}` (read-only). `baseRevision` is the pin's own revision, null for none; a stale write answers `409 TAKE_REPAIR_PIN_CONFLICT`. When `pin.request` has no `prompt`, or says `promptOmitted: true`, the server uses the prompt stored on that take.

## Known traps

- **Codex stills run one at a time** by default (`imageGen.codex.parallelLimit` is 1). Queue them all and wait; raising the limit is the operator's choice.
- **Grok clips share one quota.** Queue the batch and watch `GET /api/media-jobs`; the queue waits out a rate limit and retries a busy provider.
- **Regenerate keeps edited and chosen images** (`POST /api/music-video/:id/cast-and-sets/regenerate`). With no `keys` it skips pinned (edited or chosen) images; naming a slot in `keys` re-renders it. To fix one image from a note, use `.../cast-and-sets/feedback` and `.../feedback/render`.
- **`POST /api/video-gen` accepts JSON** with `sourceImageFile`; do not upload a file for a still already in the gallery.
- **Repairing one take, keep the pinned baseline.** Before rerendering a shot whose take has a repair pin, `POST /api/music-video/:id/scenes/:sceneId/take-repair-pin/compare` with `{ proposed }` (the request you will send) and read `diff.flagged` and `mediaStatus`. Record what you saw with `.../take-repair-pin/checks` (`baseRevision` is the pin's revision). Never move the pin to the newest take; only the director promotes it.
- A `422 MUSIC_VIDEO_MEDIA_POLICY` means the project's media mode forbids that asset kind. Change the mode on purpose, not to get past the error.
- `productionMedium` (`stepped`, `beat-graphic`, or `null` to clear) is set with `PATCH /api/music-video/:id`; a stepped project's final holds frame pairs (not lip-sync shots) and the animatic previews the same. Changing it stales the final.

Details: [Music Video guide](../../../docs/features/music-video.md) and [implementation notes](../../../docs/internal/music-video-implementation.md).
