---
name: portos-plan-coverage
description: Preview and validate camera cuts for a selected range of a Film or Music Video through the read-only Plan coverage API. Invoke when an agent needs to suggest where the camera changes and why (a pause, a glance, a held reaction, a sung line), check an edited cut list for gaps, broken holds or missing coverage, gather take evidence (local transcription, a timecoded contact sheet), or export a plan, without changing the project or spending credits.
---

# Plan coverage through the API

Call the endpoints with `node scripts/portos-api.js` (see [portos-api](../portos-api/SKILL.md)). Preview and check are pure functions of the request body: they read no project, write nothing, queue no job and call no provider. A plan is a suggestion. The director applies it, if at all, with the editors' own actions (split, move a cut, choose a take), so preview and check never touch the screenplay, authored cuts, approved media or pending work.

| Endpoint | Body | Answer |
| --- | --- | --- |
| `POST /api/plan-coverage/preview` | the input below | `{ plan, check }` |
| `POST /api/plan-coverage/check` | `{ input, plan }` | `{ ok, errors, warnings, exceptions, totalFrames, expectedFrames }` |
| `POST /api/plan-coverage/transcribe` | `{ filename, syncSec, window }` | `{ words: [{ text, startSec, endSec }], sourceStartSec, sourceEndSec }` |
| `POST /api/plan-coverage/contact-sheet` | `{ filename, syncSec }` | `{ sheetUrl, columns, rows, durationSec, tiles: [{ index, sourceSec, timelineSec }], cuts }` |

`filename` is a gallery video (`data/videos`) and `syncSec` the timeline time of its source frame 0. Run the last two only when the user asks: `transcribe` sends the take's audio inside `window` to this install's local Whisper server (`server/services/voice/stt.js`; 503 `STT_UNAVAILABLE` when it is not running), and `contact-sheet` samples the take with local ffmpeg into a cached sheet. Both answer on the timeline clock. Send transcribed words as `word` cues with `source: "observed"` and a glance, reaction or action seen on a tile as an `observed` cue at that tile's `timelineSec`; `cuts` are hard cuts inside the take.

## Input

- `editor`: `film` or `music-video`. `revision`: the source state the plan is made from (a Music Video project's `updatedAt`; for Film, any string that changes with the saved script). A plan checked against another revision is `STALE_REVISION`: recalculate before an export or handoff.
- `fps` (default 24) and `window: { startSec, endSec }`. Every boundary is rounded to whole frames and the segments always tile the range, so the total frame count is conserved.
- `takes`: existing media. `syncSec` is the timeline time of the take's source frame 0 and never moves, so the soundtrack and a performance stay in sync. `inSec`/`outSec` are the usable source span after trims. Optional `cameraId`, `framing` (`SHOT_TYPES` in `server/lib/shotGrammar.js`), `move` (`CAMERA_MOVEMENTS` ids in `server/lib/cameraMovements.js`), `subjects`.
- `excluded`: takes the editor could not map (`[{ id, label, reason }]`), such as those of a sped-up, slowed or reversed shot. The plan repeats them as `leftOut`.
- `cameras`: the project's camera choices (`[{ id, label }]`); empty allows any camera. Film uses the draft's camera setups (#25113): each take's `cameraId`, `framing` and `move` come from its shot's effective setup (`server/lib/film/camera/filmCameraSetups.js`), and a deleted setup leaves the take with no camera. Music Video uses the project's cameras.
- `cues`: `kind` is `word`, `line`, `phrase`, `beat`, `action`, `glance` or `reaction`, with `startSec`, optional `endSec`, `text`, `speaker` and `source`. `observed` means measured or marked on real media (aligned lyrics, rendered voice lines, a mark on a contact sheet); `suggested` means estimated. A `reaction` span is a protected hold: silence is a valid hold.
- `holds`: protected ranges (`{ startSec, endSec, reason }`). `cuts`: authored cuts inside the range, kept unless `preferences.keepAuthoredCuts` is false.
- `preferences`: `singleShot` (one uninterrupted shot), `speechFraming` (default `close`), `minShotSec` (0.5), `maxShotSec` (none; over-long shots split on a pause between sung lines, a lyric boundary, then a beat), `maxLargeMoves` (2), `minPauseSec` (0.25).
- `locks`: segments from an earlier plan, kept verbatim while the spans between them are re-planned.

The editors build this input with `musicVideoCoverageInput` and `filmCoverageInput` in `server/lib/video/coveragePlanInputs.js`.

## Applying a plan

There is no apply endpoint. In the editors, **Apply to timeline…** rechecks the plan against the current script or board, refuses it on any error (a stale revision included), lists the edits and runs them only when the director confirms. `server/lib/video/coveragePlanApply.js` maps the plan: a moved boundary is the cut handle (a roll edit), a new cut is Split, and in Film a changed take is Use as default with the shot's clip start set to the segment's source frame so the performance stays in sync. In Film a moved boundary also keeps the later shot's text, glitches and sound cues at their film time, and its picture when the plan gives the shot no clip. A boundary the plan removes, a take a Music Video shot card must choose, and missing coverage are listed and never acted on. An agent applying a plan by hand uses the same editor endpoints (for Music Video, `POST /api/music-video/:id/scenes/:sceneId/start` and `/split` with `atSec`) after a `check` against the current revision.

## Plan and check

Each segment has `startFrame`/`endFrame` and timecodes, `takeId`, `cameraId`, `framing`, `move`, `endPose`, `sourceInTc`/`sourceOutTc`, the motivating `cue` (`kind`, `atTc`, `source`), `reason`, `coverage` and `available` (every take that covers it). A span no take covers is `coverage: "missing"`. A new angle needs new media; cropping a take never reveals an angle the camera did not see.

Errors are impossible timings: `STALE_REVISION`, `FPS_MISMATCH`, `GAP`, `OVERLAP`, `EMPTY_SEGMENT`, `DURATION_MISMATCH`, `TAKE_UNKNOWN`, `OUT_OF_BOUNDS` (outside a take's trimmed media), `SYNC_BROKEN` (source frames off the take's fixed alignment), `CAMERA_UNAVAILABLE`, `HOLD_BROKEN`, `MOVE_INCOMPATIBLE`. Warnings are creative choices: `MISSING_COVERAGE`, `SMALL_FACE`, `CUT_MID_WORD`, `REFRAMED_TAKE` (a crop), `REPEATED_DYNAMIC_MOVES`, `JUMP_CUT`, `SHORT_SHOT`. A segment's `exception: { codes, note }` moves its matching warnings to `exceptions` with the note. Errors cannot be excepted.

To correct a plan by hand, edit its segments (keep each segment's source frames equal to its frames minus the take's sync frame) and send them to `check`.

## Film: a voiced pause

<!-- example: film request -->
```json
{
  "editor": "film",
  "revision": "film:draft-1:5f2c",
  "fps": 24,
  "window": { "startSec": 0, "endSec": 8 },
  "takes": [
    { "id": "ask:ask.mp4", "framing": "close", "subjects": ["ANNA"], "syncSec": 0, "inSec": 0, "outSec": 8 },
    { "id": "answer:answer.mp4", "framing": "close", "move": "slow-dolly-in", "subjects": ["BEN"], "syncSec": -1, "inSec": 1.5, "outSec": 9.5 }
  ],
  "cues": [
    { "kind": "line", "startSec": 0.5, "endSec": 3, "text": "Did you lock the door?", "speaker": "ANNA", "source": "observed" },
    { "kind": "line", "startSec": 3.8, "endSec": 6, "text": "I thought you did.", "speaker": "BEN", "source": "observed" }
  ]
}
```

The answer (abridged): the cut falls in the pause and the answering take plays from source 00:00:04:10, because its frame 0 sits one second before the range.

<!-- example: film response -->
```json
{
  "plan": {
    "totalFrames": 192,
    "segments": [
      { "startTc": "00:00:00:00", "endTc": "00:00:03:10", "takeId": "ask:ask.mp4", "sourceInTc": "00:00:00:00", "endPose": "hold", "cue": { "kind": "range-start" } },
      { "startTc": "00:00:03:10", "endTc": "00:00:08:00", "takeId": "answer:answer.mp4", "sourceInTc": "00:00:04:10", "sourceOutTc": "00:00:09:00", "endPose": "settles close",
        "cue": { "kind": "pause", "source": "observed" }, "reason": "Cut in the 0.80s pause after “Did you lock the door?”, as BEN answers (observed)." }
    ]
  },
  "check": { "ok": true, "errors": [], "warnings": [] }
}
```

## Music Video: a sung line crossing a cut

<!-- example: music-video request -->
```json
{
  "editor": "music-video",
  "revision": "2026-01-01T00:00:00.000Z",
  "window": { "startSec": 10, "endSec": 20 },
  "takes": [
    { "id": "scene:verse", "label": "Verse", "cameraId": "cam-a", "framing": "close", "syncSec": 9, "inSec": 0, "outSec": 8 },
    { "id": "scene:crowd", "label": "Crowd", "cameraId": "cam-b", "framing": "medium", "move": "slow-dolly-in", "syncSec": 15, "inSec": 0, "outSec": 5 }
  ],
  "cameras": [{ "id": "cam-a", "label": "Camera A" }, { "id": "cam-b", "label": "Camera B" }],
  "cuts": [{ "atSec": 15 }],
  "cues": [
    { "kind": "line", "startSec": 13, "endSec": 17.5, "text": "Hold me closer in the dark", "source": "observed" },
    { "kind": "word", "startSec": 14.9, "endSec": 15.1, "text": "in", "source": "observed" },
    { "kind": "word", "startSec": 15.15, "endSec": 15.3, "text": "the", "source": "observed" }
  ]
}
```

The authored cut is kept and the line plays on across it, but the cut splits a word, so the check warns and points at the nearest gap:

<!-- example: music-video response -->
```json
{
  "plan": {
    "segments": [
      { "startTc": "00:00:10:00", "takeId": "scene:verse", "sourceInTc": "00:00:01:00" },
      { "startTc": "00:00:15:00", "takeId": "scene:crowd", "cue": { "kind": "authored", "source": "authored" },
        "reason": "Authored cut at 00:00:15:00 kept. The line “Hold me closer in the dark” carries across it on the fixed soundtrack, but the cut lands inside the word “in”." }
    ]
  },
  "check": {
    "ok": true,
    "warnings": [{ "code": "CUT_MID_WORD", "segmentIndex": 1, "message": "The camera changes at 00:00:15:00, inside the word “in”. The nearest word gap is at 00:00:15:03." }]
  }
}
```

## Check a corrected plan

The cut moved three frames later to the word gap, checked after the project changed. The correction itself is valid; the plan must be recalculated before export or handoff:

<!-- example: check request -->
```json
{
  "input": {
    "editor": "music-video",
    "revision": "2026-01-02T00:00:00.000Z",
    "window": { "startSec": 10, "endSec": 20 },
    "takes": [
      { "id": "scene:verse", "cameraId": "cam-a", "framing": "close", "syncSec": 9, "inSec": 0, "outSec": 8 },
      { "id": "scene:crowd", "cameraId": "cam-b", "framing": "medium", "move": "slow-dolly-in", "syncSec": 15, "inSec": 0, "outSec": 5 }
    ],
    "cues": [{ "kind": "word", "startSec": 14.9, "endSec": 15.1, "text": "in", "source": "observed" }]
  },
  "plan": {
    "revision": "2026-01-01T00:00:00.000Z",
    "fps": 24,
    "segments": [
      { "index": 0, "startFrame": 240, "endFrame": 363, "takeId": "scene:verse", "sourceInFrame": 24, "sourceOutFrame": 147 },
      { "index": 1, "startFrame": 363, "endFrame": 480, "takeId": "scene:crowd", "sourceInFrame": 3, "sourceOutFrame": 120, "manual": true }
    ]
  }
}
```

<!-- example: check response -->
```json
{
  "ok": false,
  "errors": [{ "code": "STALE_REVISION" }],
  "warnings": [],
  "totalFrames": 240,
  "expectedFrames": 240
}
```

`server/routes/film/planCoverage.test.js` posts every example above and matches its answer, so the examples stay true.
