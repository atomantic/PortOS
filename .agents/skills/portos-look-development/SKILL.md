---
name: portos-look-development
description: Turn a reference frame into an editable lighting and color plan for a Film or Music Video shot through the PortOS API (Develop look). Invoke when an outside agent previews a look plan, adopts selected Film Look fields, or checks the saved result without the UI.
---

# Look development through the API

Call every endpoint with `node scripts/portos-api.js` (see [portos-api](../portos-api/SKILL.md)). The Film Look studio's **Develop look** section in Film and Music Video calls the same preview endpoint, so the values match the UI.

The preview is stateless: it reads frames, measures their palettes locally with ffmpeg and saves nothing. It queues no render. Adoption goes through each editor's existing versioned save. The reference is used for analysis only. It never becomes a cast, composition or generation input.

## 1. Preview

`POST /api/film-styles/look-development/preview`. The body:

| Field | Meaning |
| --- | --- |
| `mode` | `manual` (default, local only) or `vision` (sends the frames to the chosen vision model and may spend quota) |
| `reference` | The look to match: `{"kind":"image","filename"}` (gallery), `{"kind":"video","filename","atSec"}` (Media History) or `{"kind":"mood-board-item","boardId","itemId"}`. It can be `null` in manual mode |
| `source` | The take to grade or relight, in the same shape, or `null` for the no-footage planning path |
| `manual` | Typed notes: `reference` and `source` axis text, `sourceElements` (surfaces the take shows), `texture` (`grain`, `diffusion`, `halation` from 0 to 1) and free `notes` |
| `current` | `filmLook`, `shotLook` and `inheritedLook` (universe finishing), so the diff starts from what is saved |
| `scope` | `{"kind":"film"}` or `{"kind":"shot","sceneId"}`. Lighting changes such as afternoon to dusk only apply to a shot scope |
| `locked` | Film Look control ids to leave alone |
| `overriddenShots` | Shots with their own look override. A film-wide change does not reach them |
| `carry` | `framing`, `props` or `subjects` set to `true` only when the operator asks to copy them |
| `providerId`, `model` | Vision mode only. The operator picks them, so don't choose for them |

Manual preview with a take, scoped to one shot:

```json look-preview
{"mode":"manual","reference":{"kind":"image","filename":"reference-exterior.png"},"source":{"kind":"image","filename":"take-interior.png"},"manual":{"reference":{"lightDirection":"high camera-left overcast sky","lightSoftness":"very soft"},"sourceElements":["table lamp","window"]},"scope":{"kind":"shot","sceneId":"shot-3"}}
```

No-footage planning. The plan claims nothing about a take and returns a `captureBrief`:

```json look-preview
{"mode":"manual","reference":{"kind":"image","filename":"reference-exterior.png"},"source":null}
```

```bash
node scripts/portos-api.js post /api/film-styles/look-development/preview @plan-request.json
```

The answer has these fields:

- `breakdown` lists one row per axis: light direction and softness, shadow and highlight color, palette, contrast, highlight and shadow response, exposure priority, optical texture and atmosphere. Each row has `reference`, `source` and `basis` (`measured`, `inferred`, `manual` or `unanswered`). `questions` lists the unanswered rows.
- `suggestions` names only surfaces the take shows. `limitations` lists scenery the take lacks, and the plan adds no props for it. `unsupported` lists what a grade cannot do.
- `guidance.capture` and `guidance.generation` hold capture or generation guidance. `relight` is an optional relight description scoped to the shot. `filmLook.changes` are the local Film Look changes with `before`, `after` and `evidence`. `filmLook.held` lists changes that were locked, already applied by universe finishing, or that belong to one shot.
- `inputs` says what was measured locally, which provider and model saw how many images, and in vision mode the exact `prompt` plus its `promptAdditions`.

Grain, diffusion and halation only go in `filmLook.changes`. Capture guidance then says to shoot clean so texture is applied once.

## 2. Adopt selected fields

Apply only the `filmLook.changes` the operator checked. Set those control ids to their `after` values on the base look the plan started from. Keep every other control as it is.

**Film.** Run `GET /api/writers-room/works/:id`. On the active draft's `finishing`, keep `revision`, `filmLook`, `frame`, `shots` and `cameras`. Then run `PUT /api/writers-room/works/:id/versions/:draftId/finishing` with all of them sent back, `baseRevision` set to that revision, and only `filmLook` changed (or only `shots[sceneId].filmLook` for a shot scope). The PUT replaces the whole slot, so leaving out `shots` or `cameras` erases them. A stale `baseRevision` answers 409: re-read, re-preview and apply again.

**Music Video.** Read `GET /api/music-video/:id` and note `updatedAt`. For the whole video, run `PATCH /api/music-video/:id` with `{"filmLook":{...}}`. For one shot, run `PATCH /api/music-video/:id/scenes/:sceneId` with `{"filmLook":{...}}`. If `updatedAt` changed since the preview, re-preview before you save.

Paste `guidance` and `relight` into shot prompts or notes only when asked. Adoption never touches the script, the original media or camera setups.

## 3. Check the result

Read the work or project again. Confirm that the saved look carries the adopted values and that the other controls and the shot's camera direction are unchanged. To compare the take with the reference over time, run `POST /api/video-gen/look-compare` with `{"source":{"kind":"video","id":"<take>","trim":{"startSec":0,"endSec":4}},"target":{"kind":"image","id":"<reference>.png"}}`, adding `"candidate"` for a re-rendered take. It is read-only (#25118) and the studio's **Compare look** panel shows the same measurement.

## Compare look

`POST /api/video-gen/look-compare` is read-only and calls no provider. Body `{source, target, candidate?, samples?}`. A ref is `{kind:"image"|"video", id, trim?:{startSec?, endSec?, fromEnd?}, stage?:"original"|"rendered"}`: `id` is a gallery file name, a Media History id or a video file name. Trim seconds are clamped to the clip; `fromEnd:true` counts both bounds back from the end. `samples` is 1 to 12 (default 5) frames at the midpoints of equal slices.

The answer has `target`, `source` and `candidate` (null when absent), each `{status:"ok", stage, kind, window, cuts, samples, unavailable, summary, vsTarget, observations}` or `{status:"unavailable", code, reason}` with `MEDIA_NOT_FOUND`, `MEDIA_UNREADABLE`, `TRIM_EMPTY`, `DECODE_FAILED`, `FFMPEG_UNAVAILABLE` or `MEASURE_FAILED`. Luma, cast (`chromaU`, `chromaV`), `chroma` and clip shares are fractions of full scale; `hueDeg` is degrees, null when near neutral. `summary` carries the mean, per-stat `spread` and per-cut `segments`; `acrossCut` marks a window crossing a cut. `vsTarget` is source minus target per sample with `start`, `mean` and `largest`. `observations` are prompts to look, not verdicts.

## Known traps

- `LOOK_FRAME_NOT_FOUND` (400) is raised when a filename is not in the gallery or Media History. `LOOK_FRAME_TIME` (400) is raised when a time is past the end of the video. `LOOK_FRAME_NOT_LOCAL` (422) is raised for a Mood Board pin with no local image.
- `NO_API_PROVIDER` (503) is raised when vision mode has no vision-capable API provider. Use manual mode or ask the operator to configure one.
- Keep live records out of the repo: no work ids, project ids, filenames or frames from `data/` in source, docs, fixtures or issues.

Where things live: `server/lib/film/look/lookDevelopment.js` (the plan), `server/services/filmLook/lookDevelopment.js` (frames, palette, vision), `client/src/components/media/DevelopLook.jsx` (the studio section).
