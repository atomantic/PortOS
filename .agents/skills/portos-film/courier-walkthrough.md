# Courier walkthrough

Three shots with a reverse angle, checked before any batch. Ids in `<>` come from earlier responses; step numbers are those of the [Film skill](SKILL.md#stage-order). Nothing marked free spends credits.

```text
INT. DISPATCH OFFICE - DAY

[[SHOT approach 4s | Rear view, from behind the courier]]
The courier walks up to the counter, carrying a parcel in their right hand.

[[SHOT handover 4s | Reverse angle from behind the clerk]]
The courier hands the parcel to the clerk across the counter.

[[SHOT leave 3s | From behind the clerk]]
The courier leaves empty-handed.
```

## From a clean draft

**Step 3, facts (free).** The ledger is empty. The script states the hand, so bind it as accepted:

```bash
node scripts/portos-api.js post /api/continuity/film/<workId>/entities \
  '{"name":"Parcel","type":"prop","description":"A parcel, held by the courier until the clerk takes it","dimensions":"","negatives":[],"referenceImages":[],"side":{"frame":"anatomical","value":"right"}}'
node scripts/portos-api.js put /api/continuity/film/<workId>/shots/approach/bindings/<parcelId> \
  '{"range":{"kind":"through","shotId":"handover"},"fromSeconds":null,"muted":false,"override":null}'
node scripts/portos-api.js post /api/continuity/film/<workId>/entities \
  '{"name":"Parcel handed over","type":"state_transition","description":"The clerk takes the parcel and the courier is empty-handed afterwards","dimensions":"","negatives":[],"referenceImages":[]}'
node scripts/portos-api.js put /api/continuity/film/<workId>/shots/handover/bindings/<handedId> \
  '{"range":{"kind":"onward"},"fromSeconds":2.5,"muted":false,"override":null}'
```

The side check across the reverse: in `approach` the courier's back is to the camera, so their right hand is screen right. In `handover` they face it, so the same hand is screen **left**. The script says nothing about its size or wrapping: file a guess about either as a separate entity with `"status":"suggested"`.

**Step 4, pilot (still).** `handover` is the one pilot: it has both the reverse and the changing hand. `shot-tests/suggest` names `approach` for this script (its handoff pattern does not recognise "parcel"), so choose `handover` yourself. Preview, then submit the same body if the operator wants the render:

```bash
node scripts/portos-api.js post /api/writers-room/works/<workId>/film/shot-tests/preview \
  '{"draftVersionId":"<draftId>","expectedContentHash":"<hash>","shotId":"handover","condition":"The parcel is in the courier'\''s right hand, on screen left.","mode":"<image mode the operator chose>"}'
node scripts/portos-api.js post /api/writers-room/works/<workId>/film/shot-tests \
  '{...same body...}'
```

Open the take it files and record what you saw, `met`, `violated` or `unseen` (the requirement id is in the preview's `spec`):

```bash
node scripts/portos-api.js post /api/writers-room/works/<workId>/film/shot-tests/<testId>/record \
  '{"coverage":"still","media":"<take>.png","observations":[{"requirementId":"prop-side","result":"met"}]}'
```

A parcel in the screen-right hand is in the courier's left: record `violated`, [replace the still](SKILL.md#replacing-a-bad-default) and fix the fact or prompt before step 5 renders the other shots.

## From a draft with a stale still

`handover` already has `[[TAKE <old>.png | older still]]`, showing the parcel in the courier's left hand. Because it has a picture, the stills batch leaves it alone, and the clips batch would start from it once it is approved or `onlyApproved:false` is sent.

1. **Step 3 (free).** Bind the same facts, then open the old still. The parcel is screen right: the wrong hand.
2. Reject it and save (`[[TAKE <old>.png | older still | rejected]]`).
3. **Step 4.** Pilot `handover` as above; the new take becomes the default. Mark it `approved` only after looking.

A clip already made from the old still is rejected too. Either way, the wrong hand is found before any batch.

## Then, for both

**Step 5.** Preview the stills batch and check that `continuity-*` additions name the parcel on `approach` and `handover` and the handover on `handover` and `leave`. Queue only when asked.

**Step 6.** Look at each new still and mark the good ones `approved`; the clip preview and batch skip unapproved stills.

**Step 7.** Check the three stills side by side: parcel in the right hand (screen right, then screen left), then no parcel. Preview the clips and read `still`, `sentPrompt`, `referenceImages` and price. These entities have no reference images, so only their text travels.

The clip pilot is `handover` again, with its motion requirements spelled out:

```json
{"draftVersionId":"<draftId>","expectedContentHash":"<hash>","shotId":"handover","lane":"<lane the operator chose>","rerun":true,
 "condition":"The parcel passes from the courier's right hand to the clerk.",
 "requirements":[{"id":"handoff","kind":"motion","text":"The parcel leaves the right hand and the clerk takes it."}]}
```

Watch it, compare its start, middle and end with `approach` and `leave` ([Inspecting a take](SKILL.md#inspecting-a-take)), and record with `coverage:"clip"`. If the single take muddles the exchange, split it as in [One action per take](SKILL.md#one-action-per-take) and rebind the ledger ranges to the new shot ids.

**Step 13.** After the cut renders, review the export itself with [portos-review-cut](../portos-review-cut/SKILL.md): the handoff, both joins and the empty hands.
