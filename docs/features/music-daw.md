# Music DAW

**Create › Music** (`/music` or `/music/daw`) opens a page of saved projects,
library tracks, built-in demos and audio files. Opening one of them loads the
full-screen dockable **DAW** studio, where you can write and audition code,
inspect track details and takes, and arrange multi-track mixes.
Sessions are machine-local and save as you edit; the
[DAW API](../API.md#local-daw-sessions) stores them.

## Selecting and opening projects in the DAW

With no project loaded, **Create › Music** is the project browser. With a
project open, click the project title button in the DAW header to open the same
browser as a dialog titled **Projects & Library**. There you can switch
projects, create a new project, or import and export project bundles.

- **Search** matches titles, artists and engines. On the
  **Projects & Tracks** tab, engine buttons (**All**, **PortOS Synth**,
  **Tone.js**, **SuperCollider**, **Strudel**, **Audio**) also narrow DAW
  projects and Music Library tracks. The **Demos** and **Audio Files** tabs use
  the search text only.
- **Opening any track** creates or reopens a linked DAW project without
  duplicating audio or running a render. Deleting a project keeps its track,
  which returns to **Music library**; opening it again starts a fresh project
  from the current take:
  - **PortOS Synth** tracks open live (not as a single baked audio clip) so
    the browser compiles the score and expands every named track in `song(...)`
    onto the DAW timeline with per-track waveforms, live peak meters, mute/solo,
    level faders, and draggable bar windows.
  - **SuperCollider**, **Tone.js**, and **Strudel** tracks open with their
    source code loaded into the DAW **Code** panel alongside any rendered audio
    take on the timeline.
  - **Audio** and draft tracks open with their saved take (or ready for lanes)
    and full metadata/takes in the DAW **Track** panel.
- Legacy `/music/tracks`, `/music/tracks/:id`, `/music/daw/library/:id`, and
  `/music/daw/code/...` links open the same project directly in the DAW with
  the relevant panel focused.
- In **Music › Generate**, a finished take opens straight in the DAW. When the
  song already has a project that does not hold that take, the project opens
  unchanged with **New take of _song_ is not in this project**: **Add as a lane**
  places it on a new audio lane, **Dismiss** hides the bar. The same applies to
  **Open in DAW** on a take (an imported Suno result, a take in the project
  browser) and to a link to one code take.

## Arranging

- **Add lane › From Tracks** lays a track take on a new audio lane at bar 1.
- **Add lane › Record or upload** saves an audio file, or a microphone
  recording, to the music library as a new track and lays it on a new lane. An
  upload starts at bar 1. A recording starts where the playhead was when
  recording began. Until that lane is saved the dialog stays open and leaving
  the page asks first; **Discard** drops the recording. Formats the library does
  not store, such as a browser recording, are saved as WAV.
- **Add lane › PortOS Synth** adds a live Synth lane whose compiled tracks
  expand into individual rows on the timeline (each with mute, solo, level,
  peak meter, waveform, and draggable `.during(...)` bar windows). Edit the
  score in the **Code** dock panel (commit on blur or ⌘/Ctrl+Enter) or open the
  **Synth studio** drawer in the Inspector for live remix, section, piano-roll,
  and automation editors.
- **Add lane › SuperCollider** adds a SuperCollider lane with syntax-highlighted
  code in the **Code** panel. Set a length and choose **Render** to render in
  the contained SuperCollider runtime at the session tempo (40–240 BPM), or set
  up the runtime inline.
- **Add lane › Tone.js** or **Strudel** adds a coded lane edited in the **Code**
  panel, auditioned in a sandboxed zero-network browser frame on click, and
  recorded directly onto the timeline as a WAV take.
- **Track dock panel** provides full track metadata, artist/album links,
  prompts/lyrics, audio/chiptune/drawn generators, upload/Suno/library imports,
  take history (switch, load code, arrange on timeline, remix, and **Audio →
  Video**, which opens Generate Video in audio-to-video mode), stems, synced lyrics, and MIDI transcription right inside the DAW.
- **One track per idea.** Each take takes a thumb, a note and a name.
  **Compare** plays two takes from the same second with one switch. **Merge into
  another track** moves every take, repoints albums, DAW projects and release
  songs, and deletes the emptied track; it refuses while a Music Video (as song or
  sound bed), game, video project or Code Animation plays that track. **Delete**
  names all of these and every release that uses the track, and still lets you
  delete. A rating or note syncs with the track.
- **AI code editor** in a PortOS Synth, SuperCollider, Tone.js, or Strudel lane
  writes or revises its source through the selected model writer. Review the
  proposed source and choose **Apply to lane** to replace it in one undoable
  edit. A PortOS Synth lane also offers
  [Reference audio](portos-synth.md#build-from-a-youtube-reference) and
  [Composer](portos-synth.md#revise-with-composer). Imported bundles
  (`importedCodeInert`) keep their code from running until you review it and
  choose [**Trust imported source**](daw-bundles.md).
- **Add lane › AI generator** adds a lane filled by a local music generator
  (MusicGen, AudioLDM2, ACE-Step, MiniMax Music 3, and the other diffusion
  engines). Write a prompt in the lane inspector and generate.
- A SuperCollider, Tone.js, Strudel, or AI lane keeps its takes on its linked
  track. **Takes** in the Code/Inspector/Track panels swaps an earlier take back
  in.
- Drag a clip to move it and drag its edges to trim it. The small handles at
  its top corners set the fade-in and fade-out. Moves and trims snap to the
  grid chosen in **Snap** (bar, beat, 1/4 beat, or off). Fades do not snap.
- Select a clip to edit its label, start, length, start trim, gain, playback
  rate, fades and loop.
  **S** splits it at the playhead, **D** duplicates it after itself, and
  **Delete** removes it. Double-click a clip to split it at the pointer, snapped
  to the grid (Option bypasses the snap). A looped clip cannot be split. With the
  keyboard the keys act on the clip that has focus.
- Drag from empty track space or Shift-drag from a clip to select a time range
  across lanes. Hold Option or Alt to bypass snapping. When playback is idle,
  the selection cues playback to its start.
- **Duplicate range** (⌘/Ctrl+D) copies the selected clip material and gaps
  immediately after the range in one undo step. If any selected lane has clips
  in the destination, the entire edit is refused.
- **Audition loop** (⌘/Ctrl+L) repeats the selection during playback without
  editing the project loop or the undo history. Its dashed marker sits below
  the project loop on the ruler. Toggle it off to continue playback from the
  current position. Escape clears both the selection and audition loop.
- Drag along the ruler to set the loop range and click it to seek. **Loop**
  beside the ruler starts a four-bar loop at the playhead, and the first and
  last bar selectors there change it by keyboard.
- Select a Synth track to set the first and last bar it plays in from the
  inspector, or drag its bar windows.
- **Space** plays and pauses, also right after you click a clip, button or tab
  or move a slider. A button reached with the keyboard keeps Space for itself.
- ⌘/Ctrl+Z undoes and ⇧⌘/Ctrl+Z (or Ctrl+Y) redoes. Each drag or committed
  field is one step.

### Timeline view

- **Fit** fits the whole arrangement to the timeline width and turns **Follow**
  off.
- **Follow** keeps the playhead in view during playback. Scrolling by hand or
  zooming turns it off.
- Ctrl- or Alt-scroll over the timeline zooms around the pointer.
- Click a lane's color dot to pick a swatch, or **Reset** to return to the
  automatic palette. The lane inspector has the same picker.
- **Move up** and **Move down** in a lane header reorder the lanes. The first
  and last lane disable the button that would move them past the end.

### Automation

Press **A**, or use the Automation button in the toolbar, to show the automation
rows. The key is ignored while ⌘/Ctrl or Option is held. Each lane, bus and the
master has a row with a parameter selector for gain, pan or mute; a • marks a
parameter that has a curve.

- Click empty space on a row to add a point, snapped to the grid. Option bypasses
  the snap.
- Drag a point to move it. Option frees its timing, and Shift makes value
  changes finer.
- Click a point to toggle its shape between linear and hold. Right-click, Enter
  and Space toggle at once; a click waits out the double-click window first, so
  a double-click can delete the point without a shape change. Mute curves have no
  shape.
- Double-click a point, or press Delete or Backspace on it, to delete it. A
  double-click is one undo step, and undoing it restores the point with its
  shape.
- With a point focused, Up and Down change its value and Left and Right move it
  in time. Shift makes each step finer.
- Moving a gain, pan or mute control by hand turns that curve off and keeps its
  points. **Re-enable** on the row turns it back on.

## Editing with another client

A project saves as you edit, and each save advances its revision. When another
client (an agent, or another window) saves the project you have open:

- With no unsaved edits here, the remote change loads into the open project and
  goes onto your undo history, so ⌘/Ctrl+Z reverts it.
- With unsaved edits, the header shows **Conflict** and a banner names the other
  client. **Load latest** discards your unsaved edits and shows the saved
  project. **Overwrite with mine** saves your version over it.

## Audio intelligence

Select a clip that came from a library track and open the **Audio Intel** tab
(in the left column below **Transport** in the default layout) to work on that
track's take. Results the track already holds are
marked cached and are reused, never measured again.

- **Analyze** reads tempo, key, chords and a finer waveform. **Sync Session BPM
  & Sections** sets the session tempo, key and section markers from it in one
  undoable edit. The tempo follows the clip's playback rate. The section labels
  then sit along the ruler at their starts.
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
- **Create Music Video** uses the project's song (a bounce to a track changes
  it), or the selected clip's track when the project has none, and the button's
  row names it. It starts a project from that track with its cached
  analysis, aligned lyrics, vocal stem and MIDI already on it (`POST
  /api/music-video/from-track`), then opens its setup. Pieces the track does not
  have yet are skipped; the director's own Analyze, Align and Separate steps
  stay available. It uses the track's saved take, so bounce the session to the
  track first to hand over the mix.

The **Lyrics & Chords** lane below the lanes shows section bands, chords and
the synced lyric lines on the timeline. The line being sung follows the
playhead, a click on a line seeks to it, and the pencil edits its text or moves
its start to the playhead (saved to the track). A text edit also changes that
line in the track's lyrics; section headers and the other lines stay. LRC, SRT
and VTT download from the lane header.

**Re-align lyrics** keeps every line start set by hand and times the rest again.
A line on the wrong side of a hand-set start is timed again between its
neighbours. A line that only sings a few words past a later hand-set start keeps
its other word times: just those words are fitted in before it. When a line does
not fit between its neighbours, it loses its start, shows **Needs a start** and
is left out of the exports until you set one. Correcting one time of an LRC line
that has several (`[00:10.00][00:50.00]stay here`) splits that line, so only the
edited copy changes.
A line whose words changed in the track's lyrics is timed from scratch. If the
lyrics change while an alignment runs, its result is not saved: run it again.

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

An agent can bounce a full-length Synth lane without a browser. When a
[bounce request](../API.md#local-daw-sessions) carries no compiled song for a
lane, the server interprets the lane's source itself, still without running it
as JavaScript. That covers declarative songs only. A song that uses functions
or other JavaScript needs the browser to compile it.

### Mixer

The **Mixer** panel below the timeline holds the master strip, mix buses and return buses.

- **Master:** level, three EQ bands, a true-peak limiter, and the loudness target
  (with optional **Preserve dynamics**) a bounce normalizes to. Playback applies
  the level before the limiter, as a bounce does, so a master raised above 0 dB
  is limited in playback too.
- **Mix buses:** add up to eight buses, each with level, pan, EQ, mute and solo.
  Route a lane to a bus from its header. Removing a bus sends its lanes to the
  master.
- **Return buses:** add up to four shared stereo Reverb or Delay buses. Use
  **Sends** in a lane header or inspector to set how much of that lane reaches
  each return. Mix buses and returns can also feed returns. Sends follow the
  source's fader, EQ, pan and mute or solo settings. Double-click a send slider
  to disconnect it. Removing a return clears its incoming sends in one undo step.
- Double-click a level, pan, EQ or duck slider to reset it: 0 dB for levels and
  EQ, centre for pan, 0 for a duck amount. A Synth track's level resets to 100%.
- A return has its own level, pan, EQ, mute and solo. Return solo auditions the
  selected wet paths. Delay can run in seconds or follow a note division at the
  session tempo. Ping-pong alternates the channels on successive echoes.
- **Duck under** in the lane inspector ducks a lane under another lane (for
  example a pad under the vocal), by the chosen amount.
- **Output track:** the track the session was opened from or last bounced to
  (a loop-range bounce does not move it).
  **Listen & compare** loads its takes, or a local reference, into two slots.
  It shows their loudness, true peak and differences, and switches between
  them at matched loudness from the playhead.

## Bounce and export

**Bounce** saves pending edits, then renders the session on the server.

- Bounce the full mix, or include aligned stems for audible lanes, mix buses
  and active returns.
- Full bounces include effect tails. Loop-range bounces end at the exact loop
  boundary.
- Choose WAV (24-bit), FLAC or MP3 (320k).
- Save the mix as a take on a new or existing track, or keep it as a library
  file only. Each file has a download link.
- A whole-arrangement bounce starts on the project's song, so it becomes the
  take the song plays and older takes stay. A loop-range bounce starts on a new
  track and does not change the project's song. A new track copies the song's
  artist, lyrics, prompt and concept, but does not join its album.
- The result offers **Create Music Video** for the track it saved to.

Progress streams from the media queue. **Cancel bounce** stops a queued or
running bounce.

## Suno

**Suno** in the header opens the DAW-to-Suno drawer: bounce the loop range as
an audio ingredient, send it to Suno as a private draft, and bring a Suno result
back as a tempo-matched lane. An import is a new take of the open track or a new
song. A new song that shares a track's title (number suffix aside) or lyrics
offers once to become a take of it. See [DAW to Suno](suno-mcp.md#daw-to-suno).
