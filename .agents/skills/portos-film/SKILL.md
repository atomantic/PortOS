---
name: portos-film
description: Drive a Film (a screenplay with timed shots, stills, clips, soundtrack and a cut) through the PortOS API. Invoke when an outside agent or terminal session creates a film, writes or saves its script, queues stills or clips, or prepares a cut without the UI. For music videos use portos-music-video.
---

# Making a Film through the API

Call every endpoint with `node scripts/portos-api.js` (see [portos-api](../portos-api/SKILL.md)). A film is a Writers Room work of kind `screenplay`; `:id` is the work id and `:draftId` a draft version id. `GET /api/writers-room/works/:id` returns the manifest plus `activeDraftBody`; the active draft's `id` and `contentHash` there are what every later call echoes. Stills, clips and voices spend quota or money, so run each stage only when asked, and preview before queueing.

## Stage order

1. **Create.** `POST /api/writers-room/works` with `{"title":"...","kind":"screenplay"}` (201).
2. **Write and save.** Put the script in the grammar below. `PUT /api/writers-room/works/:id/draft` takes `{"body":"...","baseDraft":{"id":"<draftId>","contentHash":"<hash>"}}`. A stale base answers `409 DRAFT_CONFLICT`: re-read the work, merge your edit into the new body, save again. Omitting `baseDraft` overwrites, so only do that on a work you just created.
3. **Stills.** `POST .../works/:id/film/stills/preview` with `{"draftVersionId","expectedContentHash","shotIds"?,"mode"?,"model"?}` lists shots, prompts, skips and the estimate, and queues nothing. `POST .../film/stills` with the same body queues (202) one still per shot without a picture. `GET .../film/stills` lists jobs; `.../film/stills/cancel-queued` and `.../film/stills/retry-failed` (POST) manage them.
4. **Review takes.** A finished render is filed as a `[[TAKE]]` note under its shot. Edit the third field to `approved` or `rejected` and save. A shot's default take is its first take that is not rejected.
5. **Clips.** `POST .../film/clips/preview`, then `POST .../film/clips`, with `{"draftVersionId","expectedContentHash","lane","model"?,"onlyApproved"?,"fromShot"?,"toShot"?,"acceptUnpriced"?}`. `lane` is `local`, `grok`, `fal`, `runway`, `higgsfield` or `google`; none is preselected, so ask the operator. Only shots with an approved still and no clip qualify (`onlyApproved:false` accepts any non-rejected still). One batch queues at most 40; the rest come back as skipped. A lane with no price (Grok) answers `409 FILM_CLIPS_PRICE_UNKNOWN` until `acceptUnpriced:true`, which only the operator's go-ahead justifies. Same list, cancel-queued and retry-failed routes under `.../film/clips`.
5b. **Test the riskiest shot first.** `POST .../film/shot-tests/suggest` names the shot whose description shows the most risk (a handoff, a required angle, a reaction). `POST .../film/shot-tests/preview` with `{"draftVersionId","expectedContentHash","shotId","condition","window"?,"constraints"?,"requirements"?,"lane"?,"mode"?,"model"?,"productionModel"?,"batchShotIds"?}` returns the plan (route `still` or `clip`, why, price or unknown, dependents, fallback, rehearsal vs production model, a reusable current result) and queues nothing. `POST .../film/shot-tests` (same body) queues only that shot. `POST .../film/shot-tests/:testId/record` with `{"coverage":"final-pose|still|clip","media":"<take file>","observations":[{"requirementId","result":"met|violated|unseen"}]}` files pass, fail or inconclusive: motion, reaction and audio need `coverage:"clip"`; a finished job proves nothing. `refused:true` records a provider refusal separately. `GET .../film/shot-tests?draftVersionId=&expectedContentHash=` lists tests with `current` and `stale`. A changed camera, reference, prompt, model or length makes a result stale; unrelated edits do not. The Film shots panel exposes the same plan and result as **Test this shot first**; the endpoints are for outside agents.

5a. **Refine a clip take.** `GET .../film/shots/:shotId/refine?source=<take file>` lists the models, the shot's stills and `draft` (`draftVersionId`, `expectedContentHash`). Dry run first, then submit the same body only when the operator asks for the render:

   ```bash
   node scripts/portos-api.js post /api/writers-room/works/<id>/film/shots/<shotId>/refine/preview \
     '{"source":"<take>.mp4","draftVersionId":"<draftId>","expectedContentHash":"<hash>","backend":"fal-kling-o3","intent":"lighting","lighting":{"change":"Warm the existing light on the far wall","where":"the far wall; keep the near face","when":""}}'
   node scripts/portos-api.js post /api/writers-room/works/<id>/film/shots/<shotId>/refine \
     '{...same body...,"expectedSourceRevision":"<preview source.revision>"}'
   ```

   The preview uploads and queues nothing; it returns `effectivePrompt`, `attachments` (the source clip only unless `referenceImages` names shot stills), `source.sentRange` (the whole file is always sent; a narrower `range` needs `acceptWholeFile:true`), `outputAudio`, `cost` and `blockers`. Seedance (`fal`) is unpriced and needs `acceptUnpriced:true`, from the operator. `includeAudio:true` keeps the source sound on Kling only. A free-form edit sends `"prompt"` instead of `intent`/`lighting`. The result is filed after the shot's takes and never becomes the default.
6. **Soundtrack and voices.** `PUT .../works/:id/versions/:draftId/soundtrack` with `{"baseRevision","tracks":[{"role","filename",...}],"voices"?}` binds tracks (roles `master`, `score`, `effects`, `dialogue`; `master` replaces score and effects). A track's optional `takes` holds alternatives (`{"filename","label",...}`); resend them with every save or they are dropped. `POST .../works/:id/film/voice-read` with `{"text","voice"}` speaks one line into the audio library and returns a take without binding it. `POST .../film/elevenlabs/read` with `{"text","voiceId","modelId"}` does so on the operator's ElevenLabs plan: list choices with `GET .../film/elevenlabs`, and send it only when the operator asked for that paid read. `POST .../versions/:draftId/soundtrack/voice-lines` with `{"contentHash","baseRevision"}` speaks the saved lines with each speaker's local voice and binds a Dialogue stem. Finishing (`.../finishing`) and previz (`.../previz`) are saved the same way.
7. **Cut.** `POST .../works/:id/film-chapter-cut` with `{"target":"film"|"chapter","chapterId"?,"draftId","contentHash","soundtrackRevision","finishingRevision"?}` builds an editable Video Timeline project (201); nothing is uploaded. `POST .../film-otio-export` takes the same body and streams a ZIP of `timeline.otio` and `media/`; its body is a ZIP, not JSON, so the `portos-api.js` text output is not a usable file: use it only to check the refusal messages, and leave the download to the Film page. Both refuse a missing take or a video shorter than its shot.
8. **Cuts made.** `GET .../works/:id/film-cuts` lists the cuts prepared from this film, newest first, with `projectId`, `chapterId`, the `contentHash` it was cut from and its latest rendered MP4 (`lastRender`) and, once one was started, that render's export review (`review`: open items, `partial`, file `state`).
9. **Review the export.** To check a rendered cut against its actions, cues, holds and joins, follow [portos-review-cut](../portos-review-cut/SKILL.md).

All paths above start `/api/writers-room`.

To match a reference frame's lighting and color on a shot (Develop look), follow [portos-look-development](../portos-look-development/SKILL.md): preview the plan, then adopt checked Film Look fields through the finishing save above.

## Script grammar

| Line | Meaning |
| --- | --- |
| `INT.`, `EXT.`, `INT./EXT`, `I/E`, `EST.` heading | Starts a scene; names the place |
| `[[SHOT <id> <N>s \| direction]]` | A timed shot; `<id>` is `[\w-]`, unique; `N` is 0.1 to 3600 seconds (3 decimals). A scene with no SHOT note gets one provisional 8 s shot that cannot hold takes |
| `[[SOUND <text>]]` | Sound cue for the shot |
| `[[CHAPTER <id> \| title]]` | Chapter boundary; `<id>` is lowercase letters, digits and hyphens |
| `[[TAKE <file> \| label \| approved or rejected]]` | A gallery file filed under the SHOT above it. Label and review are optional |
| `NAME` line then speech | Dialogue; `(V.O.)` in the name makes it narration |

Any other `[[...]]` note, a repeated id or a bad review word is a note issue, and stills and clips refuse a script that has one. **The server writes `[[TAKE]]` lines into the saved script** when a render finishes, even after you read it. Always re-read before saving and merge your changes into the current body, never overwrite it with an older copy, or you erase takes.

## Continuity ledger

Record a physical fact once (a bag on the character's left shoulder until it is set down) and let every later shot carry it. Film shares the ledger with Music Video and Creative Director; only the scope differs. Paths start `/api/continuity/film/:id` (`:id` the work id). Entities belong to the work, bindings to one saved draft version: add `?draftId=<draftId>` to name it, or omit it for the active draft.

- **Read.** `GET .../film/:id` lists `entities`, `bindings`, `shotIds` (script order), `draftId` and `rangeIssues` (a binding whose start or `through` end left the script, or whose end now comes before its start; it applies nowhere until rebound). `?shotId=<shot>` resolves the shot's effective bindings. `GET .../film/:id/shots/:shotId` returns the labelled `chips` a render adds.
- **Author.** `POST .../film/:id/entities` with `{name,type,description,dimensions,negatives,referenceImages,side?,status?}`; `type` is `prop`, `rig_or_wardrobe`, `spatial_lock` or `state_transition`. `side` is `{frame:"anatomical"|"screen",value:"left"|"right"}`: anatomical is the subject's own side and survives a reverse angle. `PUT`/`DELETE .../entities/:entityId` edit or remove one. `POST /api/continuity/universe/:universeId/entities` shares one through the linked universe instead.
- **Bind and override.** `PUT .../film/:id/shots/:shotId/bindings/:entityId?draftId=` with `{range,fromSeconds,muted,override}`. `range` is `{kind:"shot"}`, `{kind:"through",shotId}` or `{kind:"onward"}`; `fromSeconds` (state transitions only) is when the change happens inside the shot. A binding on a later shot shadows the inherited one there; `override` (any entity field) and `muted` are an exception for that one shot and never carry forward. `DELETE` the same path to remove it.
- **Suggestions.** Propose a fact with `status:"suggested"`; it is listed but never sent to a model or an audit until the director accepts it (`PUT` with `status:"accepted"`). Do not accept your own suggestions.
- **Review.** `PUT .../film/:id/shots/:shotId/settings` with `{settings:{providerId,model,usePreviousFrame}}` opts the shot's future clips into a keyframe audit (vision calls cost quota; only on the operator's request). `GET /api/continuity/assets/:assetId` returns the clip's `report` and `factsChanged` (true once the shot's facts changed since the audit, null when unknown).

Stills, clips and Image/Video Gen handoffs add the facts in effect for the shot automatically, as labelled `continuity-*` prompt additions and any reference stills the renderer still has room for; the batch preview shows them. Traps: `409 CONTINUITY_DRAFT_STALE` means the draft is no longer active (earlier versions are read-only; re-read the work); `422 CONTINUITY_SHOT_PROVISIONAL` means the shot needs its own `[[SHOT]]` note. A new version (`New version`) starts with a copy of its source's bindings; restoring a version restores its own.

## Known traps

- `DRAFT_CONFLICT` (409) on `PUT .../draft`; `FILM_STILLS_STALE` (409) on a batch whose `expectedContentHash` no longer matches the saved script. Re-read, then retry with the new hash.
- Soundtrack, finishing and previz saves send `baseRevision` (`null` when the draft has none) and answer 409 when it is stale. Adopt the revision that won, then re-apply your edit. Previz also sends `baseContentHash` and uses `PREVIZ_CONFLICT`, `PREVIZ_DRAFT_CONFLICT` and `PREVIZ_SHOT_ID_REQUIRED`.
- A shot may carry a repair pin. Before rerendering it, `POST /api/writers-room/works/:id/film/shots/:shotId/take-repair-pin/compare` with `{ proposed }` and read `diff.flagged` and `mediaStatus`; record checks at `.../take-repair-pin/checks`. Never move the pin to the newest take yourself.
- A render for a shot that left the script, or whose draft is not in the active draft's lineage, is not filed; it stays in Media History. `retry-failed` lists such shots as `changed`; queue them again from the batch.
- Paid renderers (fal, Runway, Higgsfield, Google, Grok) need the operator's choice of provider and model. Do not pick one for them, and do not queue a batch that was not asked for.
- Grok clips are 6, 10 or 15 s. A shot longer than 15 s cannot be covered by one Grok clip and is skipped; split the shot.
- Stills use the film's frame format and attach matched characters' reference sheets; do not hand-compose that.
- Keep live records out of the repo: no work ids, titles, scripts or media from `data/` in source, docs, fixtures or issues.

## Where things live

Routes: `server/routes/writersRoom.js`. Services: `server/services/writersRoom/` (`filmStills.js`, `filmClips.js`, `film/clipRefinement.js`, `filmVoiceLines.js`, `filmChapterCut.js`, `filmOtioExport.js`) and `server/services/film/filmTakeHook.js`. Script parser: `server/lib/film/filmScript.js`. Find helpers with `node scripts/lib-catalog.js --area film`.

Details: [Film guide](../../../docs/features/film.md) and [implementation notes](../../../docs/internal/film-implementation.md).
