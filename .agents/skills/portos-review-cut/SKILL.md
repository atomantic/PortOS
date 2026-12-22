---
name: portos-review-cut
description: Review one rendered Film cut or Music Video final against its required actions, cuts, holds and audible cues through the PortOS API, recording timecoded observations and the gaps you could not judge. Invoke when an outside agent or terminal session is asked to check an export, not to make one.
---

# Reviewing an exported cut through the API

Call every endpoint with `node scripts/portos-api.js` (see [portos-api](../portos-api/SKILL.md)). A review is about one exact file: the Media History entry of a render, bound to the SHA-256 of its bytes (`mediaRevision`). It never edits the film, the project, a take decision or the timeline, and it spends nothing.

## Steps

1. **Resolve the exact export.** Film: `GET /api/writers-room/works/:id/film-cuts` and take the cut's `lastRender.historyId`. Music Video: `GET /api/music-video/:id` and take `renderHistoryId`. Do not guess from file names.
2. **Open the review.** `POST /api/export-reviews` with `{"historyId":"..."}` starts one, or returns the review already open on the file's current revision. A `409 EXPORT_REVIEW_UNAVAILABLE` means the file is missing or unreadable: report that and stop.
3. **Read what must be checked.** Each entry in `items` has a `kind` (`action`, `cue`, `hold`, `join`, `silence`, `motion`), `mapping.status` and `mapping.ranges` (seconds on the export), a `window` with the cuts on both sides, and `evidence`. `measurement` evidence is automated (audio level, frozen picture, edit-map notes); it is not a verdict. `mapping.status` `trimmed-out`, `not-in-edit` or `unmapped` means the event is not placed in the export: it cannot pass from its take.
4. **Inspect only what you can.** `POST /api/export-reviews/:id/contact-sheet` returns a contact sheet image and detected hard cuts for navigation. `POST .../items/:itemId/listen` cuts a WAV of the export's own audio over an item (status `absent` when the export has no audio stream), for a tool that can actually listen. Stills cannot prove motion, contact or timing, and an audio level cannot prove a line was spoken or that no unwanted music plays. If you cannot watch the window or listen to it, leave the item `unverified`.
5. **Scan for short motion defects.** `POST /api/export-reviews/:id/motion-scan` with `{"mediaRevision"}` adds a `motion` item for each brief frame repeat, stray frame or flash it finds. Read `review.motionScan`: only `status` `complete` covers the whole picture. On `partial`, call again to continue from `covered` (stop if it no longer grows and report the gap); `unavailable` means nothing was checked. `POST .../items/:itemId/frames` returns stills of the frames before, during and after. A candidate can be deliberate, so judge it by watching: `observed` means it looks right, `missing` means it needs a fix.
6. **Record each observation.** `POST /api/export-reviews/:id/items/:itemId/verdict` with `{"mediaRevision","verdict":"observed"|"missing"|"unverified","evidenceKind":"visual"|"listening","observation","startSec","endSec"}`. An action, hold, join or motion candidate is observed by watching (`visual`); a cue or quiet section by listening. A repeat across a join passes only with `"deliberate":true`. URL-encode `itemId` (it contains `:`).
7. **Place what the edit map could not.** `POST .../items/:itemId/timing` with `{"mediaRevision","startSec","endSec","note"?}` sets an event's interval by hand. `POST .../items` with `{"mediaRevision","kind","label","startSec","endSec"}` adds something the intent did not name.
8. **Read back the saved report.** `GET /api/export-reviews/:id` returns `summary` (`unresolved`, `partial`), `handoff` (the open items with shot, take and edit links, plus `text`) and `state`. Quote the handoff, list what you left unverified and why, and say which modalities you could not inspect.

## Refusals

- `409 EXPORT_REVIEW_STALE`: the export was replaced (same filename, new bytes) or your `mediaRevision` is old. The old review stays as history; start a review of the new file.
- `422 EXPORT_REVIEW_OUT_OF_BOUNDS`: the range is outside `0..durationSec`.
- `422 EXPORT_REVIEW_MODALITY`, `EXPORT_REVIEW_NO_AUDIO`, `EXPORT_REVIEW_UNPLACED`, `EXPORT_REVIEW_REPEAT`: the evidence cannot support that verdict. Do not retry with a different evidence kind you did not actually use.

`GET /api/export-reviews?historyId=...` lists every review of an export, newest first. Reviews are for the director's judgement only; publishing and corrections stay with the human.
