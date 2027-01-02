---
name: portos-film
description: Drive a Film (a screenplay with timed shots, stills, clips, soundtrack and a cut) through the PortOS API. Invoke when an outside agent or terminal session creates a film, writes or saves its script, queues stills or clips, or prepares a cut without the UI. For music videos use portos-music-video.
---

# Making a Film through the API

Call every endpoint with `node scripts/portos-api.js` (see [portos-api](../portos-api/SKILL.md)). A film is a Writers Room work of kind `screenplay`; `:id` is the work id and `:draftId` a draft version id. `GET /api/writers-room/works/:id` returns the manifest plus `activeDraftBody`; the active draft's `id` and `contentHash` there are what every later call echoes. Stills, clips and voices spend quota or money, so run each stage only when asked, and preview before queueing.

A new control explains itself on the page; edit the guide only when the order of work, what syncs, or a hidden limit changes.

## House rules

Read the house rules first; add a rule here instead of in your own notes. `GET`, `POST` and `PATCH /api/production-rules` work as in [the Music Video skill](../portos-music-video/SKILL.md#house-rules). In a Film:

- `promptAdditions` in every stills and clips preview has the rules as one `house-rules` entry. Send `"houseRules": false` in a preview and its queue call to leave them out once, or `PUT /api/production-rules/projects/film/:id` with `{"off":true}` for the whole film.
- A rejected take says why with tags at the end of its label: `[[TAKE file.png | Wide try #extra-people | rejected]]`. A note for the next attempt sits before the tags as `{next:Warmer light}`, with `% | [ ] # { }` written as `%XX`; the shot editor writes it and starts a refine of that take from it.

## Stage order

Work top to bottom: check facts, try one risky shot, then batch. The checks are advice, not gates. The operator may skip a pilot test or keep a take you flagged; say what is unchecked and carry on. [The courier walkthrough](courier-walkthrough.md) applies steps 3 to 8 and 14 to three shots.

1. **Create.** `POST /api/writers-room/works` with `{"title":"...","kind":"screenplay"}` (201).
2. **Write and save.** Put the script in the grammar below. `PUT /api/writers-room/works/:id/draft` takes `{"body":"...","baseDraft":{"id":"<draftId>","contentHash":"<hash>"}}`. A stale base answers `409 DRAFT_CONFLICT`: re-read the work, merge your edit into the new body, save again. Omitting `baseDraft` overwrites, so only do that on a work you just created.
3. **Check facts before spending on stills (free).** Resolve the active draft (`GET .../works/:id`) and its ledger (`GET /api/continuity/film/:id`; [Continuity ledger](#continuity-ledger)).
   - Repair every `rangeIssues` entry: that binding applies to no shot.
   - Read every `coverageGaps` entry: a prop or wardrobe piece is bound in a scene and unbound in its `missingShotIds`, so those shots render without it. A range that ends at the last shot whose text mentions a prop does this. Extend it ([Continuity ledger](#continuity-ledger)), or mute it in those shots if it leaves on purpose.
   - Bind what the director or the script states. File anything you infer as `status:"suggested"`.
   - For each prop that changes hands or place, say where it is at the start and end of every shot, across each cut. Give a held prop an `anatomical` side, so a reverse angle moves it across the screen without changing hands.
   - Look at takes the draft already has ([Inspecting a take](#inspecting-a-take)) against those facts. A picture that contradicts one is stale: [replace it](#replacing-a-bad-default) before anything is rendered from it.
4. **Pilot the riskiest shot.** `POST .../film/shot-tests/suggest` with `{"draftVersionId","expectedContentHash"}` names the shot whose description shows the most risk (a handoff, a required angle, a reaction). Choose another if you know better. `POST .../film/shot-tests/preview` with `{"draftVersionId","expectedContentHash","shotId","condition","window"?,"constraints"?,"requirements"?,"expectedFinishingRevision"? (as for clips, step 8),"lane"?,"mode"?,"model"?,"productionModel"?,"batchShotIds"?,"rerun"?}` returns the plan (route `still` or `clip`, why, price or unknown, dependents, fallback, rehearsal vs production model, a reusable current result) and queues nothing. `POST .../film/shot-tests` (same body) queues only that shot.
   - A `still` route judges positions, angle and prop side. It takes the operator's image `mode` and ignores `model`.
   - A `clip` route judges motion, reaction and audio. It needs `lane` and an existing still, so it waits for step 7, and it skips a shot that already has a clip that is not rejected.
   - `POST .../film/shot-tests/:testId/record` with `{"coverage":"final-pose|still|clip","media":"<take file>","observations":[{"requirementId","result":"met|violated|unseen"}]}` files pass, fail or inconclusive: motion, reaction and audio need `coverage:"clip"`; a finished job proves nothing. `refused:true` records a provider refusal separately.
   - `GET .../film/shot-tests?draftVersionId=&expectedContentHash=` lists tests with `current` and `stale`. A changed camera, cast reference, visual prompt, model, length or continuity fact on the shot makes a result stale, as do a replaced start still and edited motion text (or Motion from still) for a `clip` test; unrelated edits do not, nor does a start offset that leaves the ordered clip the same. Testing a `clip` again also needs the shot's earlier clip, including the one a previous test filed, marked `rejected`; otherwise the shot is skipped.
   - The Film shots panel exposes the same plan and result as **Test this shot first**; these endpoints are for outside agents.

5. **Stills.** `POST .../works/:id/film/stills/preview` with `{"draftVersionId","expectedContentHash","shotIds"?,"mode"?,"model"?,"expectedFinishingRevision"?}` lists shots, prompts, skips and the estimate, and queues nothing. `POST .../film/stills` with the same body queues (202) one still per shot without a picture. `GET .../film/stills` lists jobs; `.../film/stills/cancel-queued` and `.../film/stills/retry-failed` (POST) manage them. A finishing save can set a shot's `frameReferences` (`[{"filename","name","role":"character"|"set"|"prop"}]`, up to 16), which replace the automatic cast sheets; `[]` sends none and `null` is automatic again. `GET .../works/:id/cast` lists the pictures to pick from as `references`. For an end frame, save the shot's `endFramePrompt`, then preview and queue with `"frame":"end"` and exactly one `shotIds` entry: the start still goes first as a reference, and the first end frame made becomes the shot's `endFrame`. To change one detail of a still, preview and queue with `"refine":{"source":"<file>","instruction":"…","includeReferences"?:false}` and exactly one `shotIds` entry: the instruction is the prompt, `source` (a still of that shot that is not rejected) goes first, and the result is another take. To check a still against its prompt and references when the director asks, `POST .../film/stills/check` with `{"draftVersionId","expectedContentHash","shotId","source","reviewer"?:{"providerId","model"?}}`; it may use paid quota and saves nothing.

   Read each preview row first: `prompt`, `promptAdditions` (the `continuity-*` entries are the ledger facts; `referenceImages` names the files that travel with each) and `skippedReferences`. A shot with any picture is left out unless `shotIds` names it.
6. **Review takes.** A finished render is filed as a `[[TAKE]]` note under its shot. A shot's default take is its first take that is not rejected. To play another take and approve it, as **Use in cut** does in the app, send `{"op":"use-take","shotId","filename"}` with the shot-edits call ([editing.md](editing.md#the-cut)). To reject one, edit the third field of its note to `rejected` and save.
   For film-wide curation, open `/film/<id>?panel=ingredients` or read `GET /api/writers-room/works/:id/film/ingredients`. Check `pendingDrafts` and `missingVideos` before calling the list complete. To supply extra footage, link a dedicated Catalog ingredient to the work with role `film-ingredients` and attach the gallery files to it. When asked to record a decision, PATCH the same Film endpoint with `{"kind":"video","filename":"clip.mp4","rating":"bad"}` or use `kind: "image"` for a frame. Ratings are `good`, `bad` (cutting room floor) or `null` (clear). They leave the cut intact. Respect the film's bad ratings when proposing new takes.

7. **Check each start still before animating.** The batch starts a clip from the shot's first still take that is not rejected. Compare that still with the shot's blocking and camera, the ledger, and the stills on both sides of the cut. Set motion text where the clip should not re-describe the picture (#25114): `PATCH .../works/:id/versions/:draftId/finishing` with `shots.<shotId>` `{"motionMode":true,"motionPrompt":"..."}`. It changes only what you send ([editing.md](editing.md)); the `PUT` on the same path replaces the whole finishing object. Then `POST .../film/clips/preview` (body in step 8) and read, per shot:
   - `still`: the start frame that will be sent.
   - `sentPrompt`, `sentNegativePrompt` and `promptAdditions`: the exact text and each labelled addition; `motion:true` means the motion text replaced the visual prompt.
   - `referenceImages` on each addition: the reference files that travel. An empty list means only the text goes. Room differs by lane and model, and a clip never carries cast sheets automatically, only the shot's saved `clipReferences` (same shape as `frameReferences`).
   - `clipSec`, `costUsd`, then `estimateUsd`, `unpriced` and `skipped` for the batch.

   **Handing a shot over by hand** (a provider's own site or app) inherits nothing. Copy `sentPrompt` and `sentNegativePrompt` (say so if the provider has no field for the latter), upload the `still` and every listed reference file yourself, and check that the provider shows them before submitting. `GET /api/continuity/film/:id/shots/:shotId` lists the shot's labelled facts. The app's **Open Image Gen** and **Open Video Gen** links add the facts; Video Gen starts from the still without cast sheets.

   **Bring the result back with one call.** It uploads the file, adds it as a take under the shot and, with `"use":true`, makes it the shot's first take:

   ```bash
   node scripts/portos-api.js upload /api/video-gen/upload clip.mp4 \
     '{"origin":{"prompt":"<sentPrompt>","model":"<model id>","provider":"<slug>","sourceIds":["<still file>"]},"target":{"kind":"film","workId":"<id>","draftId":"<draftVersionId>","shotId":"<shotId>","use":true}}'
   ```

   A still goes to `/api/image-gen/upload`. The answer is the saved media item with `take` and `placement`. When `placement.placed` is false the file is already saved: read `placement.error` and do not upload it again. A placed take changes the script, so read the work again for its new content hash.

   Now pilot one clip (step 4, route `clip`), and watch it before batching the rest.

8. **Clips.** A shot's saved `clipReferences` and `endFrame` (one of its stills) go with the clip where the lane and model take them; the preview's `skippedReferences` and `endFrameSkipped` say what stays behind, and `startFrameGuides: true` means the clip may not open exactly on its start still. A finishing save of `startFrameLayout: true` sends that still to Grok for place and blocking only, so the references lead; `layoutSkipped` says why a preview ignores it. `POST .../film/clips/preview` (step 7), then `POST .../film/clips`, with `{"draftVersionId","expectedContentHash","lane","model"?,"onlyApproved"?,"fromShot"?,"toShot"?,"acceptUnpriced"?,"expectedFinishingRevision"?}` (the draft's `finishing.revision` or null, so a speed or start-offset change since the preview is refused with `409 FILM_STILLS_STALE` instead of billing a new length). `lane` is `local`, `grok`, `gemini`, `fal`, `runway`, `higgsfield`, `google` or `vivix`; none is preselected, so ask the operator. Only shots with an approved still and no clip qualify (`onlyApproved:false` accepts any non-rejected still). One batch queues at most 40; the rest come back as skipped. A lane with no price (Grok or Gemini) answers `409 FILM_CLIPS_PRICE_UNKNOWN` until `acceptUnpriced:true`, which only the operator's go-ahead justifies. Same list, cancel-queued and retry-failed routes under `.../film/clips`.

   For another take, send `shotIds: [shotId]` and `startStill` (the filename of a frame on that shot) in both preview and queue. Set `onlyApproved: false` to allow an unrated frame. Rejected frames stay excluded, except a 3D rehearsal that you pick. Use **Render on** in the shot editor or **Takes & Prompt → Prepare a frame or clip** in the inspector. Pick a saved frame or pause the video and use **Use current frame**. Save the draft before queueing. Check the requested pixel size and provider length against the shot's cut aspect and duration. **Advanced prompts and generators** opens the separate prompt tools. Gemini uses its own clip length and needs a 16:9 or 9:16 source, including widescreen capture for a cropped film.

9. **Edit a clip take.** `GET .../film/shots/:shotId/refine?source=<take file>` lists the models, `references` (the shot's stills, its saved picks and the film's cast, environment and object pictures) and `draft` (`draftVersionId`, `expectedContentHash`). Dry run first, then submit the same body only when the operator asks for the render:

   ```bash
   node scripts/portos-api.js post /api/writers-room/works/<id>/film/shots/<shotId>/refine/preview \
     '{"source":"<take>.mp4","draftVersionId":"<draftId>","expectedContentHash":"<hash>","backend":"fal-kling-o3","intent":"lighting","lighting":{"change":"Warm the existing light on the far wall","where":"the far wall; keep the near face","when":""}}'
   node scripts/portos-api.js post /api/writers-room/works/<id>/film/shots/<shotId>/refine \
     '{...same body...,"expectedSourceRevision":"<preview source.revision>"}'
   ```

   The preview uploads and queues nothing; it returns `effectivePrompt`, `attachments` (the source clip only unless `referenceImages` names pictures: listed `id`s or any other gallery image), `source.sentRange` (the whole file is always sent; a narrower `range` needs `acceptWholeFile:true`), `outputAudio`, `cost` and `blockers`. Seedance (`fal`) is unpriced and needs `acceptUnpriced:true`, from the operator. `includeAudio:true` keeps the source sound on Kling only. A free-form edit sends `"prompt"` instead of `intent`/`lighting`. The result is filed after the shot's takes and never becomes the default.
   **Borrow a take's motion instead** (Runway Creative) when a rehearsal has the right blocking and the wrong people. A shot that is blocked in 3D can make its own rehearsal (**3D rehearsal** under [Other endpoints and refusals](#other-endpoints-and-refusals)). This makes a new clip; it does not edit the source. Under `.../film/shots/:shotId/refine/reference`:
   - `GET ?source=<take>.mp4` returns `draft`, `motionTakes`, `guides` (files with `role` and `name`), `facts`, `suggestedPrompt` and `runs`. `POST /models` lists the models that can take and quote a motion clip with images, with their limits; it is free.
   - `POST /preview` with `{...draft,"source","model","prompt","duration","ratio"?,"resolution"?,"audio"?,"images":[{"filename","role"?,"name"?}]}` uploads nothing. Read `attachments`, `facts`, `omissions`, `effectivePrompt`, `cost.credits` and `blockers`. Give `role` (`cast`, `set`, `still`, `continuity`) and `name` for an image that is not a listed guide.
   - `POST` the same body plus `"expectedRevision":"<preview revision>","expectedCredits":<cost.credits>` only when the operator approves that charge. It uploads the files to Runway and spends workspace credits. A `409` means an input or the price changed: preview again and ask again. Never resend after an `unknown` run; the operator checks Runway's task history first.
   - `POST /runs/:runId` with `{"action":"check"}` files a finished clip after the shot's takes. Then check it as in [Checking blocking against the cut](#checking-blocking-against-the-cut).
   - To record it as a shot test, send `"reference":{...}` (the fields after `draft`) to the step 4 preview and submit routes instead of `lane`, `mode` and `model`.
   **Extend a short clip** (hosted Veo or Seedance clips). `POST /api/video-gen/history/<clip history id>/extend` with `{"prompt":"what happens next","filmShot":{"workId","draftId","shotId"},"dryRun":true}` returns the exact `body`, `estimatedCostUsd` and `reviewedPlan`. The history id is normally the take file's name without its extension. Send the same request with `"dryRun":false` and that `reviewedPlan`; the longer clip is filed as another take labelled `Extended`, and the cut keeps its take. A changed request answers `409 EXTEND_PREVIEW_CHANGED`. A failed extension is not part of `clips/retry-failed`; preview it again.
10. **Soundtrack and voices.** `PUT .../works/:id/versions/:draftId/soundtrack` with `{"baseRevision","tracks":[{"role","filename",...}],"voices"?}` binds tracks (roles `master`, `score`, `effects`, `dialogue`; `master` replaces score and effects). A track's optional `takes` holds alternatives (`{"filename","label",...}`); resend them with every save or they are dropped. To keep a full-length `score` or `effects` sound in step with later picture edits, send `"followShots":{}` on its track once, while the sound fits the saved shots, instead of cutting and re-uploading the sound after each edit. The save returns `followShots.pieces`; resend them unchanged with every later save (`{}` would read the current shots again). `POST .../versions/:draftId/soundtrack/follow-shots` returns the file each such track plays now and the shots with no sound in it (`layout.silentShotIds`). `POST .../works/:id/film/voice-read` with `{"text","voice"}` speaks one line into the audio library and returns a take without binding it; the same text and voice return the same file unless you add `"again":true`. `POST .../film/elevenlabs/read` with `{"text","voiceId","modelId"}` does so on the operator's ElevenLabs plan: list choices with `GET .../film/elevenlabs`, and send it only when the operator asked for that paid read. `POST .../versions/:draftId/soundtrack/voice-lines` with `{"contentHash","baseRevision"}` speaks the saved lines with each speaker's local voice and binds a Dialogue stem; `"respeak":<index>` also speaks that one entry of the track's `lines` as a new read. Keep each line's `take` when you resend the track. Finishing (`.../finishing`) and previz (`.../previz`) are saved the same way. A designed title over a shot: `POST .../versions/:draftId/title-design` with `{"shotId","text","subtitle"?,"startSec"?,"endSec"?,"brief"?,"note"?}` (the call saves these words and times on the shot, and an absent one keeps the shot's own; `note` revises the showing design; `.../title-design/preview` returns the exact request without sending it). It answers 202, `GET .../works/:id/film/title-designs` lists the run until it ends, and the checked design lands in that shot's `finishing.shots[shotId].textEffect.design`.
11. **Render from Film.** To look at a few shots with their effects, use the preview in [editing.md](editing.md#5-check) instead. Use `POST .../works/:id/film-render` with `{"target":"film"|"chapter","chapterId"?,"draftId","contentHash","soundtrackRevision","finishingRevision"}` from the active saved draft. Send null for absent revisions. Watch `GET /api/video-timeline/:jobId/events` through completion or use the verified `lastRender` returned without a job. Reuse this operation after edits. It keeps one output per target, protects kept and referenced masters and moves eligible superseded exports to Trash. Only make a separate editable copy on request via `POST .../works/:id/film-chapter-cut?independent=true`. The older `film-chapter-cut` endpoint creates a separate timeline on every call. For OTIO use `POST .../works/:id/film-otio-export` with the same body. Download the ZIP from Film because the CLI prints text. For a teaser of chosen shots, without deleting any, send `film-chapter-cut?independent=true` with `"target":"shots"` and the ids in play order, e.g. `{"target":"shots","shotIds":["s15","s3","s7"],"draftId","contentHash","soundtrackRevision","finishingRevision"}`. The film's sound is left out (`notes` says so); add a track in that timeline.
12. **Cuts made.** `GET .../works/:id/film-cuts` lists the cuts prepared from this film, newest first, with `projectId`, `chapterId`, the `contentHash` it was cut from and its latest rendered MP4 (`lastRender`) and, once one was started, that render's export review (`review`: open items, `partial`, file `state`).
13. **Say what changed.** `GET .../works/:id/versions/:draftId/changes?since=<draftId>` (`since` defaults to the version it was made from) returns `shots` (`shotId`, `changes` among `added`, `removed`, `moved`, `take`, `length`, `clipStart`, `finishing`, old and new number `from`/`to`, default takes `before`/`after`, and for `finishing` the names of the changed `settings`), `soundtrack` and `look`. Report edits by shot id from this, not from memory; numbers shift when a shot is added. `GET .../works/:id/versions/:draftId/shots` lists a version's shots by number and id with lengths, playing takes and settings ([editing.md](editing.md#2-find-the-shot)). `since:null` with `shots:null` means there is nothing to compare. `GET .../works/:id/versions` gives each version's counts.
14. **Review the export.** A good take does not show the cut is good. Verify the actual rendered file by following [portos-review-cut](../portos-review-cut/SKILL.md) steps 1 to 7.

To change a cut that exists (trim, split, join, move, add or remove shots, speed, dissolve, look, text), follow [editing.md](editing.md): it starts with a new version, which is the way to undo. When the owner asks for ideas instead, file them with `POST /api/project-reviews/film/:id/suggestions` ([editing.md](editing.md#7-suggest-instead-of-changing)); the owner accepts or dismisses each one.

Above, paths starting `/works` or `...` are under `/api/writers-room`; continuity paths are written in full.

To match a reference frame's lighting and color on a shot (Develop look), follow [portos-look-development](../portos-look-development/SKILL.md): preview the plan, then adopt checked Film Look fields through the finishing save above.

## One action per take

Give each take one physical action you can watch from start to finish. A handoff is two: the offer (the intent insert) and the receipt (its consequence).

```text
[[SHOT offer 2s | Reverse angle from behind the clerk]]
The courier lifts the parcel over the counter in their right hand.

[[SHOT receive 2s | Reverse angle from behind the clerk]]
The clerk takes the parcel and the courier lets go.
```

Reuse an end frame only when the next shot continues the same camera angle, as `receive` does here: once `offer` has a clip, `POST .../film/shots/receive/handoff-frame` extracts its last shown frame and returns `filename`. Add `[[TAKE <filename> | From previous shot]]` under `receive` as its first usable still and save. A shot from a new angle needs its own still.

## Inspecting a take

Look at the selected media, not the job status. In the Film shot editor, **Compare** shows two takes side by side. An agent on the PortOS machine can open the files under the install's `data/images/` and `data/videos/`; `scripts/portos-api.js` prints text and cannot download them. Take the beginning, middle and end of a clip into a temporary directory, then compare them with the last frame of the shot before and the first frame of the shot after:

```bash
ffmpeg -ss 0 -i <clip>.mp4 -frames:v 1 <tmp>/start.png
ffmpeg -ss <half the length> -i <clip>.mp4 -frames:v 1 <tmp>/middle.png
ffmpeg -sseof -0.1 -i <clip>.mp4 -frames:v 1 <tmp>/end.png
```

Three frames can show a wrong hand, not smooth motion or timing. Watch the clip for those, and say so if you cannot.

### Checking blocking against the cut

Use this for a take made from a rehearsal, and for any shot with several people or a reverse. **Edit clip › Borrow its motion › Compare with the rehearsal** lines up the same frames. At the start, action and end, compare the rehearsal, the take, the previous shot's last frame and the next shot's first frame:

1. **Count the people**, including those partly hidden. Name an extra, missing or duplicated person.
2. **Check every mark.** For rows of seats, list who sits where, row by row. An empty seat in the rehearsal stays empty.
3. **Screen direction.** Note which way each person faces and moves on screen. A mirrored shot plays flipped, so judge the flipped picture.
4. **Eyelines.** Two people looking at each other look in opposite screen directions across the cut. In a reverse, the camera has crossed to face the other way: near and far rows swap, a person's own left hand stays their left, and each keeps the same mark.
5. **Identity.** Match faces, wardrobe and surfaces to the photographs, not to the rehearsal's stand-ins.

Open the frame and look at it before you use it anywhere else: as a start still, a **Start from previous shot** frame, a reference or an approved take. One wrong count or swapped seat carries into every shot made from it. If a check fails, mark the take `rejected` and say which check failed.

## Replacing a bad default

1. Keep the old take. Change its note to `[[TAKE <file> | <label> | rejected]]` and save.
2. If another good still is filed, it is now the default once every still above it is rejected. Otherwise render one with `POST .../film/stills` and `shotIds:["<id>"]`; the new take is appended below.
3. Re-read the work, inspect the new take, mark it `approved` and save. A clip made from the old still stays the shot's clip, and blocks a new one, until you reject it too.

## Script grammar

| Line | Meaning |
| --- | --- |
| `INT.`, `EXT.`, `INT./EXT`, `I/E`, `EST.` heading | Starts a scene; names the place |
| `[[SHOT <id> <N>s \| direction]]` | A timed shot; `<id>` is `[\w-]`, unique; `N` is 0.1 to 3600 seconds (3 decimals). A scene with no SHOT note gets one provisional 8 s shot that cannot hold takes |
| `[[SOUND <text>]]` | Sound cue for the shot |
| `[[CHAPTER <id> \| title]]` | Chapter boundary; `<id>` is lowercase letters, digits and hyphens |
| `[[TAKE <file> \| label \| approved or rejected]]` | A gallery file filed under the SHOT above it. Label and review are optional. A rejected take may say why with tags at the end of its label: `#extra-people`, `#wrong-face-or-outfit`, `#wrong-direction`, `#talking-mouth`, `#wrong-era-or-look`, `#broken-motion`. `#rehearsal` marks a 3D rehearsal that is kept out of the cut, not a bad take |
| `NAME` line then speech | Dialogue; `(V.O.)` in the name makes it narration |
| `(at +1.5s)` line under `NAME` | The line starts that many seconds from its shot's start (`-` is before it). Without it a shot's first line starts with the shot and the next follows it. `merge` and `move-cut` shot edits write it to keep lines at their film time, so leave it in place |

Any other `[[...]]` note, a repeated id or a bad review word is a note issue, and stills and clips refuse a script that has one. **The server writes `[[TAKE]]` lines into the saved script** when a render finishes, even after you read it. Always re-read before saving and merge your changes into the current body, never overwrite it with an older copy, or you erase takes.

## Continuity ledger

Record a physical fact once (a bag on the character's left shoulder until it is set down) and let every later shot carry it. Film shares the ledger with Music Video and Creative Director; only the scope differs. Paths start `/api/continuity/film/:id` (`:id` the work id). Entities belong to the work, bindings to one saved draft version: add `?draftId=<draftId>` to name it, or omit it for the active draft.

- **Read.** `GET .../film/:id` lists `entities`, `bindings`, `shotIds` (script order), `shotScenes` (each shot's scene heading in the same order, null when unknown), `draftId` and `rangeIssues` (a binding whose start or `through` end left the script, or whose end now comes before its start; it applies nowhere until rebound). `coverageGaps` is advice, not a broken range: `{entityId,shotId,endShotId,missingShotIds}` for an accepted `prop` or `rig_or_wardrobe` that stops, or has a hole, partway through a scene. The same heading counts as the same scene, also after a cutaway. To close one, bind the entity at `shotId` with `range:{"kind":"through","shotId":"<endShotId>"}`, keeping any `muted`, `override` and `fromSeconds` already saved there. A muted shot is not reported, nor is a departure explained by a `state_transition` that names the prop and starts at or after its last shot. `?shotId=<shot>` resolves the shot's effective bindings. `GET .../film/:id/shots/:shotId` returns the labelled `chips` a render adds.
- **Author.** `POST .../film/:id/entities` with `{name,type,description,dimensions,negatives,referenceImages,side?,status?}`; `type` is `prop`, `rig_or_wardrobe`, `spatial_lock` or `state_transition`. `side` is `{frame:"anatomical"|"screen",value:"left"|"right"}`: anatomical is the subject's own side and survives a reverse angle. `PUT`/`DELETE .../entities/:entityId` edit or remove one. `POST /api/continuity/universe/:universeId/entities` shares one through the linked universe instead.
- **Bind and override.** `PUT .../film/:id/shots/:shotId/bindings/:entityId?draftId=` with `{range,fromSeconds,muted,override}`. `range` is `{kind:"shot"}`, `{kind:"through",shotId}` or `{kind:"onward"}`; `fromSeconds` (state transitions only) is when the change happens inside the shot. A binding on a later shot shadows the inherited one there; `override` (any entity field) and `muted` are an exception for that one shot and never carry forward. `DELETE` the same path to remove it.
- **Suggestions.** Propose a fact with `status:"suggested"`; it is listed but never sent to a model or an audit until the director accepts it (`PUT` with `status:"accepted"`). Do not accept your own suggestions.
- **Review.** `PUT .../film/:id/shots/:shotId/settings` with `{settings:{providerId,model,usePreviousFrame}}` opts the shot's future clips into a keyframe audit (vision calls cost quota; only on the operator's request). `GET /api/continuity/assets/:assetId` returns the clip's `report` and `factsChanged` (true once the shot's facts changed since the audit, null when unknown).

Stills, clips and Image/Video Gen handoffs add the facts in effect for the shot automatically, as labelled `continuity-*` prompt additions and any reference stills the renderer still has room for; the batch preview shows them. Traps: `409 CONTINUITY_DRAFT_STALE` means the draft is no longer active (earlier versions are read-only; re-read the work); `422 CONTINUITY_SHOT_PROVISIONAL` means the shot needs its own `[[SHOT]]` note. A new version (`New version`) starts with a copy of its source's bindings; restoring a version restores its own.

## Other endpoints and refusals

Paths are under `/api/writers-room/works/:id` unless written in full. `node scripts/portos-api.js describe <method> <path>` shows what one call accepts (full path, parameters as `:id`). Do not download the whole API description.

- **Library.** `GET /api/writers-room/works?status=` takes `active` (neither complete nor archived) or a comma list of work statuses. `GET /api/mood-boards/:id/usages` lists the films and other records linking a board.
- **Add or edit credits.** `PUT .../works/:id/film/credits-shot` takes
  `{baseDraft:{id,contentHash}, credits, shotId?, artworkImageId?}`. Omit
  `shotId` to append. Supply it to revise the existing card. `credits` accepts
  Music Video credits fields such as `durationSec`, `title`, `layout`, `lines`
  (role/name), `socials` (platform/handle), and `backgroundImageId`. For a
  custom design, upload finished PNG, JPEG, or WebP artwork to the image gallery
  and pass the returned filename as `artworkImageId`. The response contains the
  refreshed `work` and `shotId`. Prepare or update the cut from the new revision.
- **Frame a cut.** In the finishing save, `frame: {aspect:"4:3",height:1080,sourceAspect:"16:9",fit:"crop"}` requests widescreen footage and crops it to 1440×1080. Use `aspect:"9:16",height:1920` for 1080×1920. Omit `sourceAspect` to generate at the output size or omit `fit` to fit the complete take. On one shot, `framing:{fit:"crop",x:20,y:50}` places the window 20% across the horizontal travel after mirroring. Add `zoom` (1 to 3) to enlarge it and `to:{x,y,zoom}` to move it there by the end of the shot. Set `framing:{fit:"fit"}` to keep the whole take or clear the override with `framing:null`. Send these with the finishing `PATCH`, which keeps everything else. Check the edges on Stage before preparing the cut.
- **Update a cut.** `POST .../film-cuts/:projectId/update` with `{draftId, contentHash, soundtrackRevision, finishingRevision?, expectedUpdatedAt}` re-prepares that timeline and answers `{project, overlaysPastEnd, detached, lastRender?}`. It replaces the shots, Film Look, frame and soundtrack tracks and keeps overlays, other audio and the name. Overlays and sounds attached to a shot move with it. `detached` lists those now pinned to program time because their shot is gone (`reason` `picture-gone`, `before-start` or `past-end`), and attached Film sounds the film no longer has (`removed`). A timeline saved since `expectedUpdatedAt` answers 409. Reload the cuts in that case.
- **Spend.** `GET .../film/spend` returns this machine's metered total by provider, plus `since`.
- **Previous-shot frame.** `POST .../film/shots/:shotId/handoff-frame` answers `{filename, fromShotId}` for what the cut last shows of the previous shot: the still it plays, or a frame of its clip (with `atSec`). It answers 409 with a plain reason when the previous shot has no usable take or is a credits card.
- **Join shots by their frames.** `POST .../film/shots/:shotId/end-from-next` with `{draftVersionId, expectedContentHash, expectedFinishingRevision}` lists the first picture the next shot shows as a still after this shot's takes and saves it as `endFrame`. `POST .../film/shots/:shotId/trade-frames` takes the same fields plus `startStill` and swaps that still with `endFrame`. A playing clip stays first; with no clip the cut shows the new start still. Both answer `{filename, work}`. A 3D rehearsal as the start still answers `409 FILM_HANDOFF_LAYOUT`.
- **Loop.** `POST .../film/shots/:shotId/frame-loop` with `{draftVersionId, expectedContentHash, frames:[<picture filenames in order, 2-24>], holdSec, pingPong?, overlapFrames?, layouts?}` plays the shot's stills, or any other saved picture, over and over as a silent clip that covers the shot, files it as the last take and answers `{filename, seconds, work}`. It is encoded locally and costs nothing. `holdSec` is 0.04 to 30. `overlapFrames` (24 fps) keeps a picture beneath the next and `layouts` places each one, `{x, y, scale, rotation, opacity}` or null for full frame, as in a Music Video photo sequence.
- **Date stamp.** `POST .../film/shots/:shotId/image-treatment` with `{draftVersionId, expectedContentHash, treatment}` treats one usable still of the shot (`treatment` is a Music Video image treatment and its `imageId` the still) and files the copy as the last take: `{filename, work}`. The still stays as it is. It runs locally and costs nothing. `GET` the same path with `?treatment=<JSON>` for a preview PNG.
- **Start stills.** `GET .../film/start-check` compares each clip shot's first played picture with its start still, locally and without writing. Treat `different`, `missing` and `unreadable` rows as review candidates. `POST .../film/shots/:shotId/start-frame` with `{draftVersionId, expectedContentHash, signature}` saves the clip picture as the start still; `409 FILM_START_STALE` means check again. To keep a different still on purpose, save the row's `signature` as that shot's finishing `keptStart`.
- **Refine refusals.** `POST .../film/shots/:shotId/refine` and its preview answer `409 FILM_STILLS_STALE` when the draft changed and `409 CLIP_REFINEMENT_SOURCE_STALE` when the clip changed.
- **Motion-reference refusals.** `409 FILM_REFERENCE_STALE` (draft or a file changed) and `409 FILM_REFERENCE_QUOTE_CHANGED` (price changed). `POST .../refine/reference/runs/:runId` also takes `{"action":"dismiss"}` once the operator has checked Runway's history.
- **Repair pins.** `GET .../film/take-repair-pins`, `PUT .../film/shots/:shotId/take-repair-pin` with `{baseRevision, pin}` (`pin:null` clears) and `POST .../take-repair-pin/checks` with `{baseRevision, check}`. A stale `baseRevision` answers `409 TAKE_REPAIR_PIN_CONFLICT`.
- **Previz.** `PUT .../versions/:draftId/previz` takes `{baseRevision, baseContentHash, previz:{cast, shots}}`. Key times are fractions of the shot (0 to 1). Out-of-range values, non-increasing key times and unknown cast instances answer 400; new blocking on a shot without a stable ID answers `409 PREVIZ_SHOT_ID_REQUIRED`. A refused write changes nothing.
- **3D rehearsal.** `POST .../film/shots/:shotId/blocking-render` with `{"what":"still"|"clip","draftVersionId","expectedContentHash","at"?,"expectedPrevizRevision"?}` draws the saved blocking of a shot on this machine, with no model. `still` is the frame at `at` (a fraction of the shot, 0 by default), for a layout start frame. `clip` is the whole shot as a silent MP4 at 24 fps, up to 12 s, filed with its first frame as a still. It answers 202 `{"jobId"}`; read `GET .../blocking-render/:jobId/events` (SSE: `progress`, where `committing:true` means it can no longer be canceled, then `complete` with `filename`, `error` or `canceled`), `GET .../blocking-render` for the running job and `DELETE .../blocking-render/:jobId` to cancel. One runs at a time on the install. Refusals: `422 FILM_BLOCKING_NOT_BLOCKED`, `FILM_BLOCKING_TOO_LONG` or `FILM_BLOCKING_NOT_DRAWN`, `409 FILM_BLOCKING_CHANGED`, `FILM_BLOCKING_BUSY` or `DRAFT_CONFLICT`. The results are takes with `#rehearsal` at the end of the label and review `rejected`, which only keeps them out of the cut: they are not bad takes, so do not remove the tag or count them as failed tries. Only review `approved` puts one in the cut. Send the still as `startStill` with `onlyApproved:false`, and the clip as `source` of `.../refine/reference`.
- **Compare look.** See [portos-look-development](../portos-look-development/SKILL.md#compare-look).

### Development library

Working files (maps, plans, diagrams, viewers) under `.../development`. They are local to this machine and not in bundles.

| Method and path (after `.../development`) | Purpose |
| --- | --- |
| `GET /` | The active library with `missing` flags. `?view=summary` gives counts and bytes (mutations accept it too); `?view=page` takes `q`, `kind`, `status`, `shotId`, `removed=1`, `sort=largest`, `cursor`; `?view=detail&artifactId=ID` returns one artifact or `artifact:null`. |
| `POST /` | Multipart `file` plus `kind` (map, plan, diagram, reference, comparison, viewer, other), optional `title`, `status`, `draftId`, and `shotIds`/`notes` as JSON arrays. Send `artifactId` instead of `kind` to add a version. PNG, JPEG, SVG, Markdown, MP4, single-file HTML or ZIP up to 512 MiB. Use a ZIP for source folders and a self-contained HTML viewer for playback. ZIP versions always download as attachments. |
| `GET /:artifactId/file?version=N` | The bytes, sandboxed by type; `&download=1` returns the original. |
| `PATCH /:artifactId` | `{title?, draftId?, shotIds?}`; `draftId:null` or `shotIds:[]` clears a link. `{deleted:false}` on its own restores a removed entry. |
| `POST /:artifactId/restore` | `{version}` copies that version forward as current. |
| `POST /:artifactId/review` | `{status, version?, note?}` |
| `POST /:artifactId/notes`, `PATCH /:artifactId/notes/:noteId` | `{text, target?, version?}`; `{resolved}` |
| `DELETE /:artifactId` | Remove from the library; files stay on disk. |

```sh
node scripts/portos-api.js upload /api/writers-room/works/<work-id>/development seating.png '{"kind":"map","shotIds":["dinner"]}'
```

A file from another work, an invalid ID or path, or missing bytes answers 404; an unsupported type or malformed field 400; a draft outside the work 422. Viewer HTML runs in an opaque-origin sandbox with no network, API, storage, cookies or form submission.

## Known traps

- `DRAFT_TEXT_PENDING` (409), or `activeDraftTextPending: true` on `GET .../works/:id`: the script's latest text has not arrived from the operator's other machine, and `activeDraftBody` is the older text or empty. Do not edit it. Wait, or ask the operator; `"replacePendingText": true` on `PUT .../draft` replaces the newer text everywhere, so send it only when they say so.
- `DRAFT_CONFLICT` (409) on `PUT .../draft`; `FILM_STILLS_STALE` (409) on a batch whose `expectedContentHash` no longer matches the saved script. Re-read, then retry with the new hash.
- Soundtrack, finishing and previz saves send `baseRevision` (`null` when the draft has none) and answer 409 when it is stale. Adopt the revision that won, then re-apply your edit. Previz also sends `baseContentHash` and uses `PREVIZ_CONFLICT`, `PREVIZ_DRAFT_CONFLICT` and `PREVIZ_SHOT_ID_REQUIRED`.
- A shot may carry a repair pin. Before rerendering it, `POST /api/writers-room/works/:id/film/shots/:shotId/take-repair-pin/compare` with `{ proposed }` and read `diff.flagged` and `mediaStatus`; record checks at `.../take-repair-pin/checks`. Never move the pin to the newest take yourself.
- A render for a shot that left the script, or whose draft is not in the active draft's lineage, is not filed; it stays in Media History. One that finishes while the script's text is pending is filed when that text arrives. `retry-failed` lists such shots as `changed`; queue them again from the batch.
- Paid renderers (fal, Runway, Higgsfield, Google, Grok) need the operator's choice of provider and model. Do not pick one for them, and do not queue a batch that was not asked for.
- Grok clips are 6, 10 or 15 s. A shot longer than 15 s cannot be covered by one Grok clip and is skipped; split the shot.
- Stills use the film's frame format and attach matched characters' reference sheets unless the shot has its own `frameReferences`; do not hand-compose that.
- Keep live records out of the repo: no work ids, titles, scripts or media from `data/` in source, docs, fixtures or issues.

## Where things live

Routes: `server/routes/film/filmWork.js`, `film/filmDevelopment.js` and `filmBundle.js`. Services: `server/services/writersRoom/` (`filmStills.js`, `filmClips.js`, `film/clipRefinement.js`, `film/referenceTake.js`, `filmVoiceLines.js`, `filmChapterCut.js`, `filmOtioExport.js`) and `server/services/writersRoom/film/takeHook.js`. Script parser: `server/lib/film/filmScript.js`. Find helpers with `node scripts/lib-catalog.js --area film`.

Details: [Film guide](../../../docs/features/film.md) and [implementation notes](../../../docs/internal/film-implementation.md).
