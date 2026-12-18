# Music DAW

The **DAW** tab of Music (`/music/daw`) opens saved music, edits and renders
code, and arranges audio takes and generated parts on a multi-track timeline. Sessions are machine-local and save as you edit;
the [DAW API](../API.md#local-daw-sessions) stores them.

## Open existing music or write code

**Search tracks** searches the music library by title, artist or engine. Use
**Edit code** on any take with supported saved source, or **Arrange audio**
on any saved audio take. Tracks with only a current audio file are also
available. **Browse audio files** selects files directly from the shared music
library, even when they are not attached to a track. Opening code reads the original track and take rather than creating
a session or copying the track. **Save as take** keeps the edited version on
the same track; **Arrange saved take** hands that exact recording to the
arrangement workspace.

The DAW timeline already had live PortOS Synth lanes and contained SuperCollider
renders. The former Code page also had Tone.js and Strudel, provider-assisted
creation and revision, prompt preview, code recovery, reference audio and MIDI
inputs, source-specific playback tools, and a saved-take editor. Use **Search tracks**
in the DAW to find a track by title or artist, then choose the exact take and
**Edit code** or **Arrange audio**. Choose **New track** in the search menu to enter
the source editor without creating a session. Links to the former Code page still
open the same take or demo.

PortOS Synth and SuperCollider can be arranged as editable source lanes with
**Arrange source**. Tone.js and Strudel run in their existing browser editors;
save a take to arrange their audio. Those two engines are not live timeline
lanes.

## Music projects

Track metadata, engine filters, uploads, and take management live under **Manage track library** in the DAW. Old Tracks links still open the same track.

Saved audio and code tracks, including PortOS Synth (Walzer), SuperCollider,
Tone.js and Strudel, are already available under **Open DAW project**. The first open prepares
one arrangement from the saved take. Later opens reuse it, including edits; the
upgrade does not bulk-import, duplicate takes, or run a render. Existing
hand-built arrangements are kept separately. Synth and SuperCollider projects
keep the source and saved audio in the lane. Tone.js and Strudel use the saved
audio on the timeline; their exact source still opens in the DAW source editor.

- `/music/daw` lists sessions and creates one with a title and tempo.
- `/music/daw/:sessionId` opens the workstation. The session ID is in the URL,
  so a session is linkable and survives a reload. Use **Open DAW project** in
  the editor to switch sessions or choose **Manage projects** for the full list.
- **Open in DAW** on a current take opens its music project. Historical take handoffs can still add that exact take to any arrangement.
- **Arrange source** in the DAW code editor (PortOS Synth or SuperCollider) creates a
  session whose first lane holds the editor's code. A Synth session uses the
  tempo its `song({ bpm })` header names.
- In Music › Generate, check **Open the take in the DAW when it is ready** on
  the Render step to go to `/music/daw/new` with the finished take instead of
  its track.

## Arranging

- **Add lane › From Tracks** lays a track take on a new audio lane at bar 1.
- **Add lane › Record or upload** saves an audio file, or a microphone
  recording, to the music library as a new track and lays it on a new lane. An
  upload starts at bar 1. A recording starts where the playhead was when
  recording began. Formats the library does not store, such as a browser
  recording, are saved as WAV.
- **Add lane › PortOS Synth** adds a lane of Synth code, starting with a short
  part at the session tempo. Edit it in the lane inspector. A change applies
  when you leave the editor or press ⌘/Ctrl+Enter. The inspector's **Synth
  studio** drawer opens the code editor's live remix, section, piano-roll and
  automation editors on the lane. Their edits rewrite the lane's code, and
  each one is one undo step.
- **Add lane › SuperCollider** adds a lane of SuperCollider code. In the lane
  inspector, set a length and choose **Render**. The contained SuperCollider
  runtime renders it at the session tempo (40–240 BPM). Set up the runtime once
  from the DAW source editor with **SuperCollider** selected.
- **AI code editor** in a Synth or SuperCollider lane writes or revises its
  source through the same model writer as the DAW Code editor. Review the
  proposed source and choose **Apply to lane** to replace it in one undoable
  edit. If you changed the lane in the meantime, the proposal remains
  downloadable but cannot overwrite the new source. Apply updates a Synth
  lane through its normal live compiler; a SuperCollider lane still renders
  only when you press **Render**.
- **Add lane › AI generator** adds a lane filled by a local music generator
  (MusicGen, AudioLDM2, ACE-Step, MiniMax Music 3 and the other engines the
  Tracks generator offers). Write a prompt in the lane inspector and generate.
  For Chiptune or a drawn waveform, make the take in Music › Tracks and add it
  with **From Tracks**.
- A SuperCollider or AI lane keeps its takes on its own track, named after the
  session and lane. Each new take replaces the lane's clip at bar 1. **Takes**
  in the lane inspector swaps an earlier take back in.
- Drag a clip to move it and drag its edges to trim it. The small handles at
  its top corners set the fade-in and fade-out. Moves and trims snap to the
  grid chosen in **Snap** (bar, beat, 1/4 beat, or off). Fades do not snap.
- Select a clip to edit its label, start, gain, playback rate, fades and loop.
  **S** splits it at the playhead, **D** duplicates it after itself, and
  **Delete** removes it. A looped clip cannot be split.
- Drag along the ruler to set the loop range and click it to seek.
- ⌘/Ctrl+Z undoes and ⇧⌘/Ctrl+Z (or Ctrl+Y) redoes. Each drag or committed
  field is one step.

## Audio intelligence

Select a clip that came from a library track and **Audio intelligence** (under
the timeline) works on that track's take. Results the track already holds are
marked cached and are reused, never measured again.

- **Analyze** reads tempo, key, chords and a finer waveform. **Sync Session BPM
  & Sections** sets the session tempo, key and section markers from it in one
  undoable edit. The tempo follows the clip's playback rate.
- **Split into Stems** (2, 4 or 6 stems) adds each stem as a lane laid over the
  clip's start, trim, speed and fades, and mutes the full mix. Stems already
  separated can be added again with **Add as lanes**. **Route to Synth Sampler**
  or **Route to Vocoder** adds a PortOS Synth lane that plays the selected clip
  as a library sample (or modulates a sawtooth carrier). The sampler holds up to
  five minutes of a clip, so a longer clip is covered for its first five minutes.
- **Transcribe to MIDI** runs MuScriptor (installed on first use). **Add as
  Editable Synth Lanes** makes one Synth lane per MIDI track, placed through the
  clip; notes beyond the converter's bar limit are reported and left out.
  **Download .mid** saves the transcription.
- **Align Lyrics** times the track's lyric sheet against the take, using a
  separated vocal stem when there is one.
- **Create Music Video** starts a project from the track with its cached
  analysis, aligned lyrics, vocal stem and MIDI already on it (`POST
  /api/music-video/from-track`), then opens its setup. Pieces the track does not
  have yet are skipped; the director's own Analyze, Align and Separate steps
  stay available. It uses the track's saved take, so bounce the session to the
  track first to hand over the mix.

The **Lyrics & Chords** lane below the lanes shows section bands, chords and
the synced lyric lines on the timeline. The line being sung follows the
playhead, a click on a line seeks to it, and the pencil edits its text or moves
its start to the playhead (saved to the track). LRC, SRT and VTT download from
the lane header.

## Playback and mixing

All lanes play on one Web Audio clock. Each clip starts sample-accurately at its
place on the timeline, so lanes cannot drift apart. Each lane has mute, solo,
level, pan and three EQ bands (120 Hz shelf, 1 kHz peak, 6 kHz shelf). These
use the same mute, solo, pan and EQ rules as the server bounce. Sidechain
ducking is heard only in a bounce.

A Synth lane plays as one pass from bar 1. Its code compiles in the browser,
in the code editor's sandboxed frame, and plays live through an AudioWorklet on the
DAW's clock. Each pass starts and stops on the same samples as the audio clips,
through play, pause, seek and loop. A committed edit swaps in at the same place
in the bar without stopping the transport. A failed edit leaves the last version
playing and shows the compile error in the lane inspector.

The lane's waveform on the timeline is drawn from the same compiled song. A lane
holds as much code as the code editor and may last as long as a session (six hours).
A browser without AudioWorklet cannot play Synth lanes, but it still compiles
them for a bounce.

A bounce sends each Synth lane's compiled song with the request, so the server
renders exactly what plays in the browser and never runs song code itself. The
server checks each song as the browser does, then renders it in a worker that
streams the lane to disk, so a long lane does not grow its memory. A bounce
waits until every Synth lane it includes has compiled its current code, and
names a lane that does not compile. Server-side Synth renders run one at a
time; a bounce that starts during another render waits for it.

### Mixer

The **Mixer** panel below the timeline holds the master strip and the mix buses.

- **Master:** level, three EQ bands, a true-peak limiter, and the loudness target
  (with optional **Preserve dynamics**) a bounce normalizes to.
- **Mix buses:** add up to eight buses, each with level, pan, EQ, mute and solo.
  Route a lane to a bus from its header. Removing a bus sends its lanes to the
  master.
- **Duck under** in the lane inspector ducks a lane under another lane (for
  example a pad under the vocal), by the chosen amount.
- **Output track:** the track the session was opened from or last bounced to.
  **Listen & compare** loads its takes, or a local reference, into two slots.
  It shows their loudness, true peak and differences, and switches between
  them at matched loudness from the playhead.

## Bounce and export

**Bounce** saves pending edits, then renders the session on the server.

- Bounce the full mix, or the mix plus every lane and bus as aligned stems.
- Bounce the whole arrangement or only the loop range.
- Choose WAV (24-bit), FLAC or MP3 (320k).
- Save the mix as a take on a new or existing track, or keep it as a library
  file only. Each file has a download link.

Progress streams from the media queue. **Cancel bounce** stops a queued or
running bounce.

## Suno

**Suno** in the header opens the DAW-to-Suno drawer: bounce the loop range as
an audio ingredient, send it to Suno as a private draft, and bring a Suno result
back as a tempo-matched lane. See [DAW to Suno](suno-mcp.md#daw-to-suno).
