# Film

Open **Create → Film** or **Open in Film** on a Writers Room draft. Both editors share the active draft, its versions and its Cast links. No song, analysis, provider or model call is required.

## Write and rehearse

Choose **Write screenplay** for a new project. For an existing film, **Read & edit script** opens the formatted screenplay at the shot currently on screen. Bookmark a shot at `/film/:workId/script/:shotId`.

- Use **Edit** beside a shot for action, dialogue, narration and sound notes. The camera direction, timing and leading take notes stay outside the passage.
- Choose **Edit full text** for headings, shot order, camera notes, timing and takes. On a saved draft, **Import .fountain** loads a local screenplay for review. Use **Export .fountain** to keep a text copy with gallery filenames. Media files travel separately.
- **Done editing** returns to the formatted read. **Rehearse** previews the changes immediately. Fix invalid notes before rehearsal. Local audition files remain available while switching between script and rehearsal.
- **Save script** or ⌘S / Ctrl+S updates the active Writers Room version. **New version** copies the saved text and makes that copy active. Use it before beginning a rewrite if you want to preserve an earlier cut. Save changes before preparing new media.
- If another editor changed the version or text, save and snapshot requests with the original draft ID and content hash return a conflict. Export the unsaved text before reloading to reconcile changes.

## Time a scene

Start scenes with INT. or EXT. Use blank lines between paragraphs. A scene with no shot notes gets one provisional eight-second shot. For the shooting draft, put a note above each shot giving it a stable ID, duration in seconds and optional camera direction. Give each speaker a separate block. Put (V.O.) after a name for narration.

```text
EXT. STATION - MORNING

[[SHOT platform 6s | Locked wide]]
[[TAKE departure.png | Starting frame]]
[[TAKE departure.mp4 | First motion pass]]
The last train leaves.
[[SOUND The rails hum.]]

LEE (V.O.)
I used to count the carriages.

[[SHOT watch 3.5s | Insert]]
The second hand sticks.
```

The notes are a small screenplay convention. The reader supports plain text, scene headings, action, speaker blocks and these notes. Keep the same shot IDs across revisions for bookmarks. Reusing an ID or giving an invalid duration produces a warning. Cues occupy their shot's span. They are editorial suggestions until timed against recorded sound.

## Review and generate

- Use Play or Space, the ruler, shot stepper and zoom controls to rehearse the cut. The timeline shows narration, dialogue and sound direction separately. **Voice cues** downloads the spoken lines with their shot windows. **Try narration** places a local recording at time zero.
- Choose **Prepare a frame or clip**. Review the editable prompt drawn from the scene heading, camera direction and action. Dialogue and narration stay separate. Open Video Gen directly, or open Image Gen and send the selected frame to Video Gen. Select the provider and model in the generator. Opening a form spends no credits.
- Try a local blocking pass, a still or several clips using **Try frames or clips**. Select a take to restart that shot. The shot length stays fixed. Clips play muted, stop at the cut and hold their last frame if short. Local files and prompt edits are temporary. Keep originals outside the browser.
- To save take options, import the originals into the gallery and list their filenames in TAKE notes under a SHOT. The first file is the default. Change the order in the draft to keep a different default. The gallery owns the media, so keep those assets available on the machine playing the draft. TAKE notes stay out of visual prompts and spoken cues.
- For a lower-cost iteration, test movement on a still before selecting a draft video renderer. Record the chosen input and the result for each attempt. Distinguish a provider refusal from a technical failure or a creative miss. Review motion and sound before any upscale.

## Soundtrack

The **Soundtrack** panel saves audio with the active draft version. Upload WAV, MP3, M4A, OGG or FLAC files up to 256 MB, or pick one already in the audio library. Bind one full-length **Master**, or independent **Score** and **Effects** tracks. A **Dialogue** track can accompany either. Each track has a start offset, level and mute.

- Tracks play on the picture clock. Shot durations never change. Audio stops at the end of the cut, and a short recording ends early without affecting the others.
- Bindings save as you change them, apart from **Save script**. **New version** copies them, and switching versions in Writers Room restores that version's tracks. Drafts without a soundtrack are unchanged.
- A file that is missing on this machine is reported on its track. Full-sync peers copy the audio library; other peers receive the bindings without the audio.
- **Try narration** remains a temporary local audition.

## Shared editing boundaries

Writers Room owns the text, versions and story links. Film derives a seconds-based shot list without writing a second script. The Music Video shot timeline, ruler, zoom, transport and text tracks accept that projection. Music Video continues to own beats, lyrics and master-track analysis. Neither path needs to pretend a timed screenplay is a song.

This view is a script rehearsal and take comparison workspace. The separate [Video Timeline](./video-generation.md) handles persistent clip assembly, overlays and audio beds. A production cut should reference the work, draft version, content hash and shot ID so editing a draft cannot silently replace the basis for an accepted take. Keep review decisions tied to the chosen assets. Public posting remains a separate action.
