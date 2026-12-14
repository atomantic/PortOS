# PortOS Synth

Open **Music → Code → PortOS Synth** (`/music/code/synth`). Search for the **Neon Arcade** demo, choose **New track**, or try **New ambient sketch**. Press Play. All three work locally without a model. A library song saves its next take on the same track. A new sketch creates a track on first save.

## Work by ear

- Drag across the ruler in either direction to loop whole bars. **L** starts a four-bar loop at the playhead or clears the current loop. The first and last bar selectors also allow a one-bar loop. Space toggles playback, the arrow keys move by bar, and Home returns to the start. These shortcuts yield to text inputs.
- **M** mutes and **S** solos. Multiple solos can play together. Mute takes precedence. Select a lane name to find its declaration in the code. Collapse the spectrum to make more room.
- **Capture mix** stores the current faders and intensity for this session. Adjust them, then use **Swap mix** to compare. Saving a take includes the faders, intensity and source effects. Mute, solo and loop selection affect listening only.
- **Export stems** renders one full-length 48 kHz stereo WAV per click for the full arrangement. Synth takes default to the exact song length. Type a shorter length for an excerpt or a longer length to repeat. Each WAV needs about 11 MiB per minute and must fit in browser memory and a single RIFF file. A stem plays at unity fader level with all intensity layers enabled. Silent parts can still trigger sidechains. Master processing runs independently for each stem, so the sum can differ from the full mix.
- **Arrangement** lists passages worth hearing again. It compares note attacks, pitches and activity. A shared bass register can be an intentional doubling. Listen before deciding to change it.

## Develop a phrase

Open a saved take, including a Daily Synth Sketch, and loop a passage. Choose **Favorite loop** under **Favorite passages**. The browser holds up to twelve favorites. **Develop** opens the selected bars as a new arrangement, leaving the original take alone. The source patterns remain available. Append or duplicate sections to build a longer piece.

In **Composer**, pick a foundation, motif, arrangement or mix pass. Each click on **Revise code** requests one pass from the chosen model. Try “Answer the two-bar hook an octave lower, then leave a beat of silence.” Lock the bass and drums, select a lane, or restrict changes to the active loop. The direction sliders stay automatic until moved. Expand **Revision input** to inspect what the model will receive.

**A** returns to the original. **B** auditions the proposal. A rejected or uncompilable edit leaves the last accepted score available. Try another variation, compare the proposals, or audition one changed standalone declaration. If the declaration relies on another new definition, the isolated version may fail to compile. The studio checks protected parts using compiled notes and effects. A shared setting or a sustained note crossing a loop boundary can prevent a scoped revision. **Keep variation** adopts the selected code. **Discard** returns to the original. Undo retains twelve accepted revisions and visual edits in the current session.

## Edit without flattening the pattern

- In **Piano roll**, select a lane, layer and note. Change pitch, time, duration or velocity. The inspector applies instrument and effects overrides to the layer. Draw volume, cutoff, delay or room curves or adjust their individual points. Choose **Apply to song** to hear the changes.
- **Sections** uses one-based, inclusive source bars. Name, duplicate and reorder sections, or append a loop. Tempo moves from the first BPM to the ending BPM in per-bar steps. Changing beats stretches each source bar. Section boundaries cut off held notes, while effects can ring across them. The ruler follows the resulting performance. Edit the original notes once to change all their repeats.
- The final `// @synth-studio` line carries visual edits and arrangements. The first `// PortOS mix` line on a non-default take carries the saved faders and intensity. Keep both lines when copying a song. If a source change invalidates a note override, undo it and reset the layer before changing the pattern.

## Score another workspace

Choose **Compose** on a Music Video shot list or a saved Code Animation production with timed events. Open the offered sketch in the studio. Hits follow song-relative shot starts or frame-rounded animation events. Synth can follow the full film length. The originating project stays unchanged. Use the saved audio as a separate soundtrack or layer.

Character and place actions derive a local seed for a repeatable musical theme. The starter uses that number without copying descriptions into the song. Ambient sketches use a fresh seed and slowly vary filtering and gain over repeated loops.

## Try the language

```js
import { chord, note, song, sound } from "portos-synth";

const keys = chord("<Am7 Fmaj7 Cmaj7 G6>").voicelead("c4")
  .sound("wavetable").morph(0.4).mod("lfo", "morph", 0.35)
  .mod("env", "filter", 2).modrate(0.25).gain(0.3).evolve(0.6);
const hook = note("e4 g4 a4 c5 e5 d5 c5 g4").scale("a", "minor")
  .sound("string").damping(0.14).groove("shuffle", 0.6).room(0.25);
const cuts = sound("tom").atSeconds([0, 1.75, 4.5]).gain(0.7);

export default song({ bpm: 120, bars: 4, seed: 17 }, { keys, hook, cuts });
```

`.scale()` snaps pitches after transposition. Modes include major, minor, dorian and pentatonic. `.voicelead()` tries nearby inversions. Groove presets include shuffle, mpc and late. Chain `.mod()` calls to route an LFO or note envelope to filter, pitch or wavetable position. The LFO can also control amplitude. String pitch comes from the length of its modeled delay line, so use an oscillator for continuous pitch modulation.
