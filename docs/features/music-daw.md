# Music DAW

The **DAW** tab of Music (`/music/daw`) arranges audio takes and generated parts
on one multi-track timeline. Sessions are machine-local and save as you edit;
the [DAW API](../API.md#local-daw-sessions) stores them.

## Sessions

- `/music/daw` lists sessions and creates one with a title and tempo.
- `/music/daw/:sessionId` opens the workstation. The session ID is in the URL,
  so a session is linkable and survives a reload.
- **Open in DAW** on a track take (Music › Tracks) goes to `/music/daw/new`
  with that take. From there, create a session around it or add it as a lane
  of an existing session.

## Arranging

- **Add lane › From Tracks** lays a track take on a new audio lane at bar 1.
- Drag a clip to move it and drag its edges to trim it. The small handles at
  its top corners set the fade-in and fade-out. Moves and trims snap to the
  grid chosen in **Snap** (bar, beat, 1/4 beat, or off). Fades do not snap.
- Select a clip to edit its label, start, gain, playback rate, fades and loop.
  **S** splits it at the playhead, **D** duplicates it after itself, and
  **Delete** removes it. A looped clip cannot be split.
- Drag along the ruler to set the loop range and click it to seek.
- ⌘/Ctrl+Z undoes and ⇧⌘/Ctrl+Z (or Ctrl+Y) redoes. Each drag or committed
  field is one step.

## Playback and mixing

All lanes play on one Web Audio clock. Each clip starts sample-accurately at its
place on the timeline, so lanes cannot drift apart. Each lane has mute, solo,
level, pan and three EQ bands (120 Hz shelf, 1 kHz peak, 6 kHz shelf). These
use the same mute, solo, pan and EQ rules as the server bounce. Sidechain
ducking is heard only in a bounce.
