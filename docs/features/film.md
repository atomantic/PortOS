# Film

Open **Create → Film** or **Open in Film** on a Writers Room draft. Both editors share the active draft, its versions and its Cast links. No song, analysis, provider or model call is required.

## Find a project

The library opens on in-progress screenplays. Search titles across the library, sort by title or last update, choose **All writing** to start from a story, or switch the status filter to **Completed**, **Archived** or **All statuses** (`GET /api/writers-room/works?status=` takes `active`, meaning neither complete nor archived, or a comma list of work statuses). Search, type, sort and status are kept in the page address, so Back from a film restores them. The featured screenplay shows running time, scene and shot counts, how many shots have a picture and how many stills and clips are approved. Every screenplay row also shows its runtime, a five-segment coverage bar with a text equivalent ("12 shots · 8 with picture · 3 approved") and a poster thumbnail, and the dashboard's Creative in progress widget shows the same poster with "8 of 12 shots have a picture", all without opening the film. These come from a `film` summary (`shots`, `runtimeSec`, `byStatus`, `poster`; ids and counts only) that each screenplay draft records whenever it is saved, including when a render is filed as a take. There is no migration: a draft gets its summary on its next save, and until then its row shows what it always did. Select a thumbnail to preview a still without changing the draft. Film remembers the last shot rehearsed in this browser and offers **Resume** when that screenplay and version are featured again.

## Write and rehearse

Choose **Write screenplay** for a new project. For an existing film, **Read & edit script** opens the formatted screenplay at the shot currently on screen. Bookmark a shot at `/film/:workId/script/:shotId`.

- Use **Edit** beside a shot for action, dialogue, narration and sound notes. Edit duration and camera direction alongside the passage. Leading take notes stay attached. Setting a duration or direction on a provisional shot adds a uniquely named shot note so blocking can follow it.
- Choose **Edit full text** for headings, shot order, camera notes, timing and takes. On a saved draft, **Import .fountain** loads a local screenplay for review. Use **Export .fountain** to keep a text copy with gallery filenames. Media files travel separately.
- Renders finishing while the screenplay is open in Writers Room add their take notes to the unsaved text in place, with no "changed elsewhere" banner, and the next save keeps your prose and the takes. Any other outside edit still raises the banner.
- **Done editing** saves changes to the active Writers Room version and returns to the formatted script. This works for both a single shot and the full text. If the save fails or you keep typing during the save, the editor stays open with your latest text.
- **Save script** or ⌘S / Ctrl+S saves without leaving the editor. **Rehearse** previews changes even before you save. Fix invalid notes before rehearsal. Local audition files remain available while switching between script and rehearsal.
- **New version** copies the saved text and makes that copy active. Use it before beginning a rewrite if you want to preserve an earlier cut. Save changes before preparing new media. Local auditions and the narration recording stay on screen after **New version**, because the new version holds the same text.
- If another editor changed the version or text, save and snapshot requests with the original draft ID and content hash return a conflict. Export the unsaved text before reloading to reconcile changes.

Open **Project** in the header to rename the work, change its status or choose an active version. When the status is Complete, or a link already exists, **Release link** records where the finished film was released (http or https, up to 500 characters; empty clears it). The library row and the featured film then show **Watch**. The link travels in the film bundle and in Writers Room sync as an optional work field: a peer on an older version keeps it unread rather than rejecting the work, and a peer value that is not http or https is dropped. Save unsaved edits before changing versions; switching to another saved version clears temporary auditions and the narration recording.

## Group a film into chapters

Use **Chapters** in the Film header to add a named part before a scene or at the end. Each part runs to the next chapter and can span multiple scenes. Shots before the first marker are grouped as **Opening**. A chapter with no shots can be saved as a placeholder for a later story. Save the screenplay to keep changes. In **Edit full text**, rename or move a boundary note such as `[[CHAPTER crossing | The Crossing]]`, keeping its unique ID.

**Export script** downloads one chapter as Fountain. Use **Prepare cut** on the chapter or **Prepare full-film cut** to assemble an editable copy in **Media → Video Timeline**, then render an MP4 there. Each copy uses the first saved take for each shot, the saved soundtrack sliced to the same time range, and the screenplay’s order and durations. The Film Look comes along as the timeline's finishing and each shot's own look rides on its segment, and the MP4 render grades with them. The timeline shows a **Film Look from Film** chip; **Remove** renders that timeline ungraded (undo puts it back). Each shot's cut effect, cut glitches (`transitionIn` and `transitionOut`) and in-shot glitches ride on its segment too, and the MP4 render paints them with the Music Video filters: a fade through black dips the picture to black across the cut, and a glitch lands on its frames, counted from the segment's own start so it moves with the segment. A dissolve is rendered only when both neighbours are video clips with enough spare footage past the outgoing clip's out point and before the incoming clip's in point; otherwise the cut stays a hard cut, and the render's completion notice lists the segment (the server log does too). Wipes, the beat toggle and audition-only media aren't used: they stay preview-only, and a cut prepared before shot effects were carried has none until you prepare it again. A segment's look follows it through trims, reorders and deletes, and splitting or duplicating copies it; the segment inspector shows a read-only **Look** chip with **Clear** (editing looks stays in Film). Cuts prepared before this keep their original shot timings. A missing take or video shorter than its shot must be corrected before preparing the cut. This does not upload or publish anything.

The film remembers its cuts. Each prepared timeline stores only where it came from (film, draft, content hash and chapter), and **Chapters** lists them under **Cuts of this film** with **Open**, **Open render** once the timeline has been rendered, and a **Stale** chip when the saved script is no longer the draft the cut was prepared from. The list updates when a cut is prepared or deleted, and the timeline header links back with **From film**. Cuts prepared before this was added have no source and do not appear.

**Export timeline (.otio)** sits beside **Prepare cut** (per chapter and for the full film) and downloads a zip for finishing the film in another editor. It holds `timeline.otio` (OpenTimelineIO) and `media/` with each referenced file once. V1 is each shot's default take: stills as image references with their duration, clips with their in and out points. There is one audio track per unmuted soundtrack track, named for its role (Dialogue, Score, Master, Effects), placed at its offset. The timeline has a marker per chapter and per shot id. It runs the same checks as Prepare cut and refuses with the same messages. Film Look, shot looks, fades, transitions and other effects are not exported, because OTIO has no portable form for them. Nothing is uploaded or published.

## Time a scene

Start scenes with INT. or EXT. Use blank lines between paragraphs. A scene with no shot notes gets one provisional eight-second shot. For the shooting draft, put a note above each shot giving it a stable ID, duration in seconds and optional camera direction. Give each speaker a separate block. Put (V.O.) after a name for narration.

```text
EXT. STATION - MORNING

[[SHOT platform 6s | Locked wide]]
[[TAKE departure.png | Starting frame]]
[[TAKE departure.mp4 | First motion pass | approved]]
The last train leaves.
[[SOUND The rails hum.]]

LEE (V.O.)
I used to count the carriages.

[[SHOT watch 3.5s | Insert]]
The second hand sticks.
```

The notes are a small screenplay convention. The reader supports plain text, scene headings, action, speaker blocks and these notes. Keep the same shot IDs across revisions for bookmarks. Reusing an ID or giving an invalid duration produces a warning. Cues occupy their shot's span. They are editorial suggestions until timed against recorded sound.

## Review and generate

Use **Filter shots** to find shots by status or with spoken lines. Each shot in the list carries one chip: **No picture**, **Still**, **Clip**, **Still approved** or **Clip approved**. A shot takes the best of its saved takes in that order, so an approved still outranks an unapproved clip. Rejected takes and local auditions never count as a picture. The filter shows how many shots hold each status.

In **Shot editor**, toggle **Compare** when two or more takes are available. Pick any two frames or clips, each with its own preview and actions. Left/Right arrows step shots here too. **Remove from shot** in either the shot editor or Takes & Prompt removes only the selected TAKE note as an unsaved script edit. The media remains in Media History.

On the **Takes & Prompt** panel, **Approve** and **Reject** mark the selected saved take. Each rewrites only that take's note in the screenplay, as a normal unsaved edit, so the mark follows the line through reordering, **New version**, Fountain export and bundles. A third field on a TAKE note is the review word, `approved` or `rejected`. Any other word is reported as a note issue. Choose the active button again to clear the mark. A rejected take is never the shot's default: rehearsal, the shot rail poster and **Prepare cut** use the first take that isn't rejected (a shot with only rejected takes is refused by the cut), and rejecting the default leaves the script order alone.

- Use Play or Space, Left/Right arrows (outside text and media controls), the ruler, shot stepper and zoom controls to rehearse the cut. The timeline shows narration, dialogue and sound direction separately. **Voice cues** downloads the spoken lines with their shot windows. **Try narration** places a local recording at time zero.
- The timeline's **Split at playhead** cuts an explicit shot in two without breaking the picture or its finishing. The second half (`<id>-2`) gets the same default take note, with its label (rejected takes stay behind), so both halves show the picture and **Prepare cut** still succeeds; a shot with only rejected takes splits with no take, as before. A video take continues across the cut: the second half's start offset is the first half's length added to the shot's own. The fade-out, wipe-out, in-shot glitches after the split point (at the same film time), Film Look, clip sound and saved prompt move or copy to the second half, and 3D blocking and camera keys keep their film time, each half holding the value at the cut.
- **Frame format** (Film Look panel) sets the film's aspect (16:9, 2.39:1, 1.85:1, 4:3, 1:1 or 9:16) and height (720, 1080 or 2160). A draft without one is 16:9 at 1080. It is saved with the draft's finishing state, travels in bundles and is the canvas of a prepared cut, so a stills-only cut renders at the film's size. The shot editor and the 3D view use its aspect; saved previz cameras keep their own. **Open Image Gen** and **Open Video Gen** send the frame's size, and Video Gen also receives the shot's length: it selects the shortest frame count the model offers that covers the shot, shows "Shot X runs N s", and warns when no option reaches it.
- Choose **Prepare a frame or clip**. Review the editable prompt drawn from the scene heading, camera direction and action. Dialogue and narration stay separate. Your edit saves when you leave the box, in the draft's finishing data for that shot (up to 4,000 characters; a longer prompt is refused with its count, not cut). It survives shot changes, script edits and reloads, travels in Film bundles, and **Reset to script** clears it. The work's image style and title, the place matching the shot heading and the linked characters named as speakers, or by name or alias in the action, direction or prompt, are added as chips; click a chip to leave it out. **Sent to the generator** shows exactly what is sent. Image Gen opens with the included characters' reference sheets loaded into its reference slots. Open Video Gen directly, or open Image Gen and send the selected frame to Video Gen. Both **Open** buttons wait while the script has unsaved text. Select the provider and model in the generator. **Open Video Gen** starts from the shot's first still take that isn't rejected. Opening a form spends no credits. Both buttons need a saved draft.
- A render made from those buttons for a named `[[SHOT]]` comes back to that shot. The generator shows **Rendering for Film shot <id>** with a link back. When the render finishes, the server adds `[[TAKE <file> | Still <n> · <model>]]` or `[[TAKE <file> | Clip <n> · <model>]]` (`<n>` counts that shot's takes of the kind, and the model is left off when the job has none) after the shot's existing takes in the saved draft, so the default take doesn't change. This works even if you left the page. A render started before **New version** is added to the new version; nothing is added (and a toast says the render stayed in Media History) if the active version was not made from that draft or the shot has left the script, and switching to such a version while stills are rendering asks first. Choose **Don't add** in the generator to keep a render in the gallery only. A provisional shot without a SHOT note gets no take.
- To storyboard the whole film, choose **Stills for shots without a picture** on the Shots panel. The panel lists every named shot without a picture and the prompt it will send. That prompt is the one the shot's own **Prepare a frame or clip** panel shows: the director's saved prompt, else the scene heading, camera direction and action, with the world style, the work title, the place matched from the scene heading and the characters matched from the speakers and the shot text added as labelled chips. Rows marked **Composed from the script** use the default. Each still is rendered at the film's frame format, and the matched characters' reference sheets are attached as reference images (one chip per sheet) on a renderer that takes them; a row says when a sheet is not sent because the renderer takes no more reference images or the file is gone. Choose the renderer and model; the panel states the count and renderer, and a price estimate when the renderer charges per image. Nothing is queued until you choose **Render**. **Selected shots…** renders hand-picked shots instead, and a shot that already has a picture gets another take. Each finished still is added to its shot as a take, as above. If a shot without a picture gets one before its still finishes, the shot is left alone and the still stays in the gallery. The shot list shows a spinner on each shot with a still queued or rendering, including after a reload. Save the script first; a batch refuses a script that changed since the panel read it.
- To animate the storyboard, choose **Clips for shots with a still** beside the stills button. The count is the shots with a still that is approved (clear **Only shots whose still is approved** to include any still that is not rejected), no clip take and no clip already queued. Choose the renderer (Local, Grok, fal, Runway, Higgsfield or Google) and, where it offers one, the model; nothing is preselected, and the preview waits until you choose. The dialog states the clip count, the renderer, the estimate from that renderer's pricing, and lists skipped shots with the reason (already has a clip, a clip is already rendering, still rejected or not approved, no SHOT note of its own, longer than the renderer can cover). A renderer with no price (Grok) says "Price unknown" and needs a tick before **Queue** is enabled. **From shot** and **To shot** limit the range; one batch queues at most 40 clips, and the rest are listed as skipped. Each clip starts from the shot's default still, uses the shot's **Prepare a frame or clip** prompt, the film's frame format and a length that covers the shot (the same rule Video Gen applies), goes through the media queue like any render, and is added to its shot as a `Clip <n> · <model>` take (the model is omitted when unavailable). In-flight spinners, failed shots with **Retry failed** and **Cancel queued** work as for stills. **Retry failed** (stills and clips) re-sends a failure only while its shot still matches what was queued: the job is skipped when its draft is not in the active draft's lineage, or when the shot's composed prompt (stills) or planned length and start still (clips) changed since. The response lists those shots as `changed` and the board says to queue them again from the batch; a job queued before this check recorded `expected` retries as before. Endpoints: `GET /api/writers-room/works/:id/film/clips`, `POST .../film/clips/preview`, `POST .../film/clips`, `POST .../film/clips/cancel-queued` and `POST .../film/clips/retry-failed`.
- **From storyboard** on **Takes & Prompt** lists the pictures the Writers Room Storyboard tab made for the latest script analysis, each with its scene heading. Scenes there are keyed by the analysis, not by Film shot, so nothing is matched for you: **Use as take** on a picture adds it to the open shot as a `Storyboard` take, an unsaved script edit like **Keep this take**. Nothing new is stored.
- For a video take, **Takes & Prompt** has **Clip sound** (0–100%, default 0) and **Start clip at** (seconds, default 0), saved per shot with the draft's finishing. Rehearsal un-mutes the stage clip at that volume and starts it that far into the file; **Prepare cut** sends them as the segment's volume and in-point, and a clip too short once the start is applied is refused. A draft saved before these fields existed cuts with clip sound off, matching rehearsal.
- Try a local blocking pass, a still or several clips using **Try frames or clips**. Select a take to restart that shot. The shot length stays fixed. Clips play muted unless the shot sets **Clip sound**, stop at the cut and hold their last frame if short. Local files are temporary unless you choose **Keep this take** (below). Keep originals outside the browser.
- To save take options, import the originals into the gallery and list their filenames in TAKE notes under a SHOT. The first file is the default, and the cut uses it. Choosing another take in the **Take** list or buttons only previews it; choose **Use as default** to move that saved take to the top of the shot's TAKE notes. This is a normal script edit, saved with **Save script**. **Keep this take** on a local frame or clip (in the Takes panel or the shot editor) uploads it to the gallery and adds a TAKE note named for the original file after the shot's other takes. Save the script to keep the note. When a shot shows a take other than its default, the Chapters panel reminds you that the cut uses each shot's default take. The gallery owns the media, so keep those assets available on the machine playing the draft. Media History and collections ask before deleting a picture or clip that any saved version of a screenplay lists as a take (rejected takes included); the **Used in** list names the film and shot and links to it, and **Delete anyway** still deletes. TAKE notes stay out of visual prompts and spoken cues.
- For a lower-cost iteration, test movement on a still before selecting a draft video renderer. Record the chosen input and the result for each attempt. Distinguish a provider refusal from a technical failure or a creative miss. Review motion and sound before any upscale.

## Soundtrack

The **Soundtrack** panel saves audio with the active draft version. Upload WAV, MP3, M4A, OGG or FLAC files up to 256 MB, or pick one already in the audio library. Bind one full-length **Master**, or independent **Score** and **Effects** tracks. A **Dialogue** track can accompany either. Each track has a start offset, level and mute.

- Tracks play on the picture clock. Shot durations never change. Audio stops at the end of the cut, and a short recording ends early without affecting the others.
- Bindings save as you change them, apart from **Save script**. **New version** copies them, and switching versions in Writers Room restores that version's tracks. Drafts without a soundtrack are unchanged.
- A file that is missing on this machine is reported on its track. Full-sync peers copy the audio library; other peers receive the bindings without the audio.
- **Try narration** remains a temporary local audition.

### Voice lines

**Voice lines** in the Soundtrack panel speaks the screenplay with local voices. It lists each speaker once, without parentheticals such as `(V.O.)` or `(CONT'D)`. Choose a voice for each speaker from Settings → Voice. The choices save with the draft version, **New version** copies them, and Film bundles carry them.

- **Render voice lines** uses the saved script. Each spoken block starts at its shot, and later lines in the same shot follow after a short pause. Wrylies such as `(quietly)` are not spoken. The lines are mixed into one WAV in the audio library, as long as the film, and bound as the **Dialogue** track. That track plays on the Film clock, and **Prepare cut** and Film bundles include it like any other track.
- A line that runs past its shot is still rendered and reported, for example "Shot A1: lines run 1.4 s over". Shot durations never change.
- A render keeps the Dialogue track's mute and level. The track stores a signature of the spoken lines, their voices and shot starts, plus each line's exact start and length. When the script or a voice changes, **Voice lines are out of date** appears until you render again; tracks made before this show no warning.
- Beside each overrun, **Lengthen shot by N s** adds that time to the shot's `[[SHOT]]` note in the script buffer. It is an unsaved edit; save the script, then render again. **Subtitles (.srt)** beside **Voice cues** exports one cue per line from the stored times, with the speaker's name only in shots that have more than one speaker. It is disabled when the track has no stored lines or is out of date.
- A speaker without a voice, or with a voice that is not installed, is named with a link to Settings → Voice, and nothing is bound.
- Rendering is a direct action and calls no language model. Lines whose voice and text did not change are reused from the local voice cache, so only edited lines are spoken again. A new render replaces the Dialogue binding. Earlier stems stay in the audio library, because another version may still use them.

## 3D previz

Each draft version can store 3D blocking for its shots. Blocking plays through the Music Video greybox previz evaluator on the Film clock. It needs no song, analysis, provider call or generated asset.

- Blocking is keyed by stable shot ID. Every key time is a fraction of its shot, from 0 (first frame) to 1 (the cut). Retiming or reordering shots therefore carries movement along. Use a unique note such as `[[SHOT sidewalk 8s]]` before blocking a shot. Positional `auto-N` IDs and duplicates cannot be used for blocking. Existing unassigned blocking stays saved but off the Stage. Select an empty, explicitly named shot in **Blocking**, choose the saved entry, then click **Relink to this shot**. To remove a saved entry you no longer need, select it under **Unassigned blocking** and confirm **Discard blocking**.
- The cast lists instances. Several instances can stand in for one Catalog character, for example background extras. Each instance has its own pawn color and figure scale, so a small companion stays small.
- A shot uses a built-in set (a neutral floor, a plain room or an outdoor plaza) or a linked Catalog place's greybox and one of its saved cameras. A place that is unlinked, missing or has no greybox is replaced by the neutral floor and reported for repair.
- A key holds position, body facing, pose and a head turn (yaw, pitch and roll relative to the body). Head turns interpolate by the shortest arc, so a glance can turn the head while the shoulders hold. A track can draw its eyeline.
- A shot can key its own camera position, aim and focal length. A shot with a camera holder rides that instance's eyes at seated or standing height, looks where their head turns and hides the holder.
- **New version** copies the blocking. Switching versions restores that version's blocking. Film bundles carry it and remap linked Catalog IDs on import. Versions saved before this feature have no blocking.

### Blocking in the workspace

- **Stage → 3D** draws the shot at the playhead through its taking camera. **Take** returns to the selected take at the same playhead. Play, scrub and **Previous/Next shot** drive both views, from the first frame to the last cut. **Orbit** looks around the set and draws the taking camera without changing it.
- The **Blocking** panel shows how many shots are blocked; the shot list marks each blocked shot. **Build all cuts** fills unblocked shots with unique, explicit IDs from the linked cast and leaves blocked shots as they are. **Loop shot** replays the current shot while you adjust it.
- The panel lists repairs: blocking for shots that left the script (with **Remove it**), provisional shot IDs, missing sets or saved cameras and instances that are not linked in Cast.
- **Cast** adds instances from linked characters or as named stand-ins, and sets each one's color and scale. Repeated instances are numbered ("Mara 2").
- For the shot at the playhead, pick its set, saved camera, point-of-view holder and who stays in frame. Each person's position, body facing, pose and head turn key at the playhead; **Eyeline** draws their gaze. **Key camera here** keys the camera's position, aim and focal length. **Reset shot** returns the shot to its default blocking. Every edit saves to the active draft version; while the screenplay has unsaved changes, blocking waits until they are saved.

`PUT /api/writers-room/works/:id/versions/:draftId/previz` replaces one version's blocking. Send `{ baseRevision, baseContentHash, previz: { cast, shots } }`. `baseRevision` is the stored previz revision, or `null` when the version has none. `baseContentHash` is the version's saved screenplay hash. A stale revision returns `409 PREVIZ_CONFLICT`. Blocking edited against an older saved screenplay returns `409 PREVIZ_DRAFT_CONFLICT`. New or changed blocking without a stable shot ID returns `409 PREVIZ_SHOT_ID_REQUIRED`. Unchanged unassigned records can be retained or moved to a valid shot explicitly. Out-of-range values, keys whose times do not increase and references to unknown cast instances return `400`. A refused write leaves the stored blocking unchanged.

## Development

The **Development** panel holds a work's working files: blocking and seating maps, continuity plans, diagrams, wardrobe and set references, comparison clips and interactive offline viewers. It is a dock tab in every layout. Layouts saved before it existed gain the tab in its default pane.

- Import PNG, JPEG, SVG, Markdown, MP4 or a single-file HTML viewer up to 512 MB. Other types are refused. Each upload of an existing file adds a new immutable version. **Make vN current** copies an older version forward, so history is never rewritten.
- Review is per version. **Approve vN**, **Request changes** and notes apply to the version on screen. Approving an older version leaves the current one pending.
- Maps and images open with **Fit**, **100%** and zoom steps. Interactive viewers get a large preview. **Download original** saves the exact bytes. `?dev=<id>&v=<n>` deep-links to a file and version.
- A file can link to one draft revision and to stable shot IDs (named `[[SHOT name]]` notes; positional `auto-N` IDs cannot be linked). **This shot** filters the library by the selected shot, and the import options link new files to it. Links are kept when the script changes. A shot that left the script or a revision that was removed is shown as such until you edit the links.
- Files are local to this machine, under `data/film-development/<work id>/`. They are not federated to peers and are not packed into Film bundles; the bundle export warns how many will stay behind. A file whose bytes are missing is reported on its card and in the drawer.

### Isolation

Viewer HTML runs in a sandbox with an opaque origin, including when its file URL is opened directly in a tab. Its own inline scripts, `data:` and `blob:` modules, import maps, WebAssembly, canvas and workers work. It cannot reach the network or the PortOS API, navigate the top window, read storage or cookies, or submit forms. SVG is served as an image under a scriptless sandbox and is only ever drawn with `<img>`. Markdown is rendered as text with images off; raw HTML in it is shown as text. Development files are served from `/api/writers-room/works/:id/development`, never from the `/data` static mount.

### API

All routes sit under `/api/writers-room/works/:id/development` and follow the instance password when one is set (agents send `Authorization: Bearer $PORTOS_API_TOKEN`).

| Method and path | Purpose |
| --- | --- |
| `GET /` | The library, with `missing` flags. |
| `POST /` | Multipart import: `file`, plus `kind` (map, plan, diagram, reference, comparison, viewer, other), optional `title`, `status`, `draftId`, and `shotIds` and `notes` (JSON arrays). Send `artifactId` instead of `kind` to add a version. |
| `GET /:artifactId/file?version=N[&download=1]` | The bytes, sandboxed by type; `download=1` returns the original as an attachment. |
| `PATCH /:artifactId` | `{ title?, draftId?, shotIds? }`. `draftId: null` or `shotIds: []` clears a link. |
| `POST /:artifactId/restore` | `{ version }` copies that version forward as the new current one. |
| `POST /:artifactId/review` | `{ status, version?, note? }`. |
| `POST /:artifactId/notes`, `PATCH /:artifactId/notes/:noteId` | Add a note (`{ text, target?, version? }`) or set `{ resolved }`. |
| `DELETE /:artifactId` | Remove the file from the library. |

An agent or script can import with curl against the local HTTP port:

```sh
curl -sS -H "Authorization: Bearer $PORTOS_API_TOKEN" \
  -F file=@seating.png -F kind=map --form-string 'shotIds=["dinner"]' \
  http://127.0.0.1:5553/api/writers-room/works/<work-id>/development
```

A file from another work, an invalid ID or path and a file whose bytes are missing return `404`; an unsupported type or a malformed field returns `400`; a draft that is not part of the work returns `422`.

## Shared editing boundaries

Writers Room owns the text, versions and story links. Film derives a seconds-based shot list without writing a second script. The Music Video shot timeline, ruler, zoom, transport and text tracks accept that projection. Music Video continues to own beats, lyrics and master-track analysis. Neither path needs to pretend a timed screenplay is a song.

This view is a script rehearsal and take comparison workspace. The separate [Video Timeline](./video-generation.md) handles persistent clip assembly, overlays and audio beds. A production cut should reference the work, draft version, content hash and shot ID so editing a draft cannot silently replace the basis for an accepted take. Keep review decisions tied to the chosen assets. Public posting remains a separate action.

Maintainers: the [Film implementation map](../internal/film-implementation.md) lists where a film's state, saves and cut handoff live.

Agents driving Film through the API (create, save the script, queue stills and clips, prepare a cut) follow the [portos-film skill](../../.agents/skills/portos-film/SKILL.md).
