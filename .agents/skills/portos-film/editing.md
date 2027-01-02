# Editing a cut that exists

Use this for "make shot 12 slower" or "add a dissolve". Conventions are in [SKILL.md](SKILL.md): paths starting `/works` or `...` are under `/api/writers-room`, `:id` is the work and `:draftId` a version.

## 1. Start with a way back

Read `GET /api/writers-room/works/:id` and note `activeDraftVersionId`. That is the version to go back to. `GET .../works/:id/versions/:draftId/shots?shot=12` on it shows which shot the owner means (step 2). Then `POST .../works/:id/versions`:

```json
{ "label": "Slower shot 12" }
```

The answer is the work's manifest with the new version active. It copies the script, soundtrack, finishing and blocking. Edit the new version only.

To undo everything, `PATCH .../works/:id/versions/:draftId` with the earlier version's id as `:draftId` (no body). That makes it the active version again.

## 2. Find the shot

The owner says a number, the one the Film page shows. The saves take an id, the `<id>` in `[[SHOT <id> <N>s]]`. Do not count shots in the script yourself:

```sh
node scripts/portos-api.js get '/api/writers-room/works/<id>/versions/<draftId>/shots?shot=12,kitchen-door'
```

It answers `{draftId, contentHash, finishingRevision, soundtrackRevision, runtimeSec, shots}`, and those are the revisions the save and render calls ask for. Each shot has `number`, `id`, `scene`, `chapterId`, `startSec`, `seconds`, the playing `take` (`{filename, video}` or null), `takes` (a count), `settings` (only what is set, in the shape step 3 sends) and `has` (long texts left out of `settings`: `prompt`, `motionPrompt`, `endFramePrompt`, `textEffect.design`; a `PATCH` that omits them keeps them). Leave out `shot` for every shot; `chapter=<id>` narrows to one chapter. A number or id that is not there answers 404 with the shot count, and `DRAFT_TEXT_PENDING` means the script has not arrived yet.

Numbers shift when shots are added or removed, so read again after such a change. When the request is unclear, repeat the shot's first line back to the owner before you change it.

## 3. What to send

Send only what was asked with `PATCH .../works/:id/versions/:draftId/finishing`. A field you leave out keeps its value and `null` clears it; a shot set to `null` loses all its settings. Each field of a shot is replaced as a whole, except `textEffect`, where you send only the parts that change. `filmLook`, `frame` and `cameras` beside `shots` set the whole film. Add `baseRevision` (`finishing.revision`) to have a stale change refused with 409. An id that is not in the script is refused with 422, listing the ids. A misspelled or unknown key inside an effect (`lenghtSec`, `overlap`) is refused with 400 naming it. The response holds the settings as stored.

```json
{
  "shots": {
    "<shotId>": {
      "speedFps": -12,
      "clipStartSec": 0.5,
      "cutEffect": { "style": "dissolve", "enabled": true, "overlapSec": 0.5 }
    }
  }
}
```

| The owner says | Field | Example value | Range |
| --- | --- | --- | --- |
| "slower", "faster" | `speedFps` | `-12` | Whole number, -18 to 48. Frames per second added to 24: -12 is 0.5x, -6 is 0.75x, 24 is 2x. `0.5` is refused |
| "cut the start" | `clipStartSec` | `0.5` | 0 to 3600 seconds into the take |
| "cut the end", "longer" | shot length in the script | `[[SHOT s12 3s]]` | 0.1 to 3600 seconds. Not a finishing field: save the script (`PUT .../works/:id/draft`) |
| "freeze at the end" | `holdLastFrame` | `true` | true or false. Holds at most 30 seconds |
| "play it backwards" | `reverse` | `true` | true or false |
| "flip it" | `mirror` | `true` | true or false |
| "turn the clip's sound up" | `clipVolume` | `1` | 0 to 4. 1 is as recorded. Absent is silent |
| "reframe", "crop" | `framing` | `{"fit":"crop","x":20,"y":50}` | `x`, `y` 0 to 100, or `{"fit":"fit"}` |
| "zoom in on her" | `framing` | `{"fit":"crop","x":20,"y":40,"zoom":1.5}` | `zoom` 1 to 3. 1 is the whole crop |
| "push in slowly", "pan" | `framing` | `{"fit":"crop","x":50,"y":50,"to":{"x":50,"y":40,"zoom":1.2}}` | `to` is the end of the shot and needs `x`, `y` and `zoom`. The move takes the whole shot and is soft at both ends |
| "warmer", "grainier" | `filmLook` | `{"grain":0.3,"warmth":0.2}` | Each control has its own range. Replaces the film's look on this shot. A `preset` name alone gives that preset's look |
| "glitch into the shot" | `transitionIn` | `"film-burn"` | A transition style name |
| "glitch out of the shot" | `transitionOut` | `"vhs-glitch"` | A transition style name |
| "glitch at the top on entry" | `transitionInPlacement` | `{"y":-25,"height":50}` | Set with `transitionIn`. Percent offsets `x`, `y` range from -50 to 50. Negative moves left or up. |
| "glitch on the right on exit" | `transitionOutPlacement` | `{"x":25,"width":50}` | Set with `transitionOut`. Percent `width`, `height` range from 10 to 100. |
| "wipe in" | `wipeIn` | `{"style":"iris","lengthSec":0.25}` | `lengthSec` 0.04 to 2 |
| "wipe out" | `wipeOut` | `{"style":"push-left"}` | `lengthSec` 0.04 to 2 |
| "a flash halfway through" | `glitches` | `[{"atSec":1.5,"style":"camera-flash"}]` | Up to 8. `atSec` from the shot's start, `lengthSec` above 0 to 4, `strength` 0 to 1, `count` 1 to 64, `everySec` 0.125 to 30 |
| "dissolve into the next shot" | `cutEffect` | `{"style":"dissolve","enabled":true,"overlapSec":0.5}` | `overlapSec` 0.25 to 4 |
| "fade to black" | `cutEffect` | `{"style":"fade-black","enabled":true,"overlapSec":1}` | `overlapSec` 0.25 to 4 |
| "put a title on it" | `textEffect` | `{"text":"One year later","position":"lower-left"}` | `text` 1 to 120 characters, `size` 50 to 400, `startSec` and `endSec` in seconds from the shot's start (no `endSec`: until the cut). An `endSec` that is not after `startSec` (0 when absent) is refused |

For in-shot effects, use the same percentages inside each glitch's `placement` object. Omitted offsets are zero and omitted dimensions are 100. Omit placement for the full picture. A `horizontal-slit` wipe accepts `slit` with `height` (1 to 100), `opacity` (0 to 100) and optional `offsetY` (-50 to 50).

Style names change often, so they are not listed here. A wrong name is refused with the full list.

The other finishing fields (prompts, references, end frame, camera) shape the next render. They do not change the cut.

## 4. Limits that change the result

- A dissolve is centred on the cut, half of `overlapSec` on each side, and always renders. To keep moving through it, the incoming shot needs `clipStartSec` of at least half the overlap, and the outgoing take needs as much footage past its end. A side without that holds its picture at the cut. So does a still, a shot with `speedFps` or `reverse`, and an outgoing shot that is holding its last frame. A shot shorter than its half shortens the dissolve.
- A beat toggle (`"style":"beat-toggle"`) plays only in the preview, not in the MP4.
- A glitch with `atSec` at or past the shot's end is saved but not drawn, so that lengthening the shot brings it back.
- A finished render lists what it did not draw in `lastRender.notes` (`GET .../works/:id/film-cuts`), naming shots by id. Read it after step 11.
- A wipe replaces the transition on the same side of that shot.
- A slower clip needs less footage and a faster one needs more: shot length times `(24 + speedFps) / 24`. A take that is too short blocks the cut unless `holdLastFrame` is on.

## 5. Check

1. `GET .../works/:id/versions/:draftId/changes` lists what differs from the version it was made from. It must show only what was asked.
2. After changing an effect, look at it: `POST .../works/:id/film/preview` with `{"draftId","contentHash","finishingRevision","startShotId":"<shotId>"}`, the revisions from step 2. It draws the shot with its look, text and effects as the MP4 will have them, plus the edge of the shots before and after so the cuts show. There is no sound, no model call and no change to the last export.
   - Open `files.sheet` in the answer. It is one picture of the moments in `timesSec` (seconds from the shot's start), in reading order. `"atSec":[1.5]` picks the moments, 12 at most; one alone comes at full size. `files.video` is the clip.
   - `endShotId` adds the shots up to it, 20 seconds in all. Any version works, so preview the one to go back to for a before and after.
   - `notes` lists what it could not draw. `409 RENDER_IN_PROGRESS` means an export is running: ask again when it is done. The files go a day after the last request.
3. Render (step 11 in [SKILL.md](SKILL.md)).
4. Watch the file by following [portos-review-cut](../portos-review-cut/SKILL.md).

## 6. Report

Name each changed shot by number and id, say what changed, and give the id of the version to go back to.

## 7. Suggest instead of changing

When the owner asks for ideas ("what would you change?"), file suggestions. When the owner asks for a change, make it with the steps above.

`POST /api/project-reviews/film/:id/suggestions` keeps them with the film. It starts no agent and changes nothing. The owner sees them in **Project → Request review**, each setting with its old and new value, and chooses **Accept edit** or **Dismiss**.

```json
{
  "summary": "The kitchen scene cuts away before each look lands.",
  "findings": [
    {
      "area": "pacing",
      "severity": "medium",
      "where": "Shot 12",
      "title": "The look is too short",
      "recommendation": "Play it at half speed",
      "edit": { "type": "shot-settings", "shotId": "<shotId>", "set": { "speedFps": -12 } }
    }
  ]
}
```

- `set` takes the fields of the step 3 table the way the `PATCH` does, except a title's `design`. Send only those that change: one the shot already has is refused.
- `{"type":"script-replace","find","replace"}` is the other edit. `find` must be in the saved script exactly once.
- Leave `edit` out for an idea that needs a render or several steps.
- A bad shot, field or range is refused with its path, such as `findings.0.edit.set.speedFps`, and nothing is filed.
- Accepting is refused when one of the settings changed after you filed it. Two ideas for the same setting of one shot cannot both be accepted.
