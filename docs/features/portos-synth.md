# PortOS Synth

In **Create › Music** (`/music/daw`), open a built-in demo such as **Neon Arcade** from the **Demos** tab, or choose **New project** and start with **PortOS Synth**. Press Play. Both work locally without a model. In an open project with a PortOS Synth lane, **New ambient sketch** in the **Code** panel writes a fresh score into that lane. Opening a saved PortOS Synth track expands its full set of tracks onto the DAW timeline and opens its source in the **Code** panel. A project opened from a library track saves its next take on that track; a project without a track creates one on first save.

Three more built-in songs demonstrate the sound controls. Search for **Relay Choir** and turn up the tongue lane to hear the vocoder input. In **Glass Orchard**, change the fruit lane from glass to metal while keeping its five-beat pattern. Use **Fault Current** to try a live mid-drive pass over the bass and inspect the room automation on the arch lane. Each opens as editable source and has no sample dependencies.

## Write an original piece

In **Create › Music › Generate**, the default description asks for a musical idea a listener could recognize, who plays it and how it develops. A custom **Description instruction** replaces that default.

In **Generate › Code › PortOS Synth** or the DAW’s **AI code editor**, open **Original composition** to see the advice sent with a new score. Try “Keep the kick steady. Let the bass answer the lead in its rests. Bring the opening back over a different chord.” For a piece without repeats, describe how the sound should evolve. Each write uses one model request.

With code in the editor, compare **New song input** and **Revision input**. Revisions, compile fixes, audio references and animation scripts skip the original composition advice. An agent that writes its own source can read the same advice in the `composition` addition from `POST /api/music/code/preview` with `{"language":"synth","description":"A sparse dance track"}`. Previewing uses no model.

## Build from a YouTube reference

In an open project, select a PortOS Synth lane, open the **Code** panel and choose **AI code editor**. Open **Reference audio**, paste a single YouTube video link for audio you have permission to use, then choose **Import & analyze**, or pick a saved track with **Choose library track**. PortOS saves a YouTube source in your music library and measures up to ten minutes locally. Play the original and expand **What the model receives** to check the estimated tempo, energy changes, rhythm and pitch clues. Describe the lane if you want the new score to keep certain parts of the arrangement or change others. Before writing, check the exact text under the buttons. A lane with code labels it **New song input** for a new score and **Revision input** for a revision.

Choose **Write from reference** to send those measurements, not the recording, to the selected model. The result is a proposed Synth score, not an audio copy or exact transcription. Choose **Apply to lane** to replace the lane's code, then audition it and **Save take**. Removing a reference does not delete the imported track.

## Work by ear

- Drag across the ruler in either direction to loop whole bars. **L** starts a four-bar loop at the playhead or clears the current loop. The first and last bar selectors also allow a one-bar loop. Space toggles playback, the arrow keys move by bar, and Home returns to the start. These shortcuts yield to text inputs.
- **M** mutes and **S** solos. Multiple solos can play together. Mute takes precedence. Select a lane name to find its declaration in the code. Collapse the spectrum to make more room.
- **Capture mix** stores the current faders and intensity for this session. Adjust them, then use **Swap mix** to compare. Saving a take includes the faders, intensity and source effects. Mute, solo and loop selection affect listening only.
- Synth takes default to the exact song length. Type a shorter length for an excerpt or a longer length to repeat.

## Perform a remix

Start playback and open **Live remix**. Choose a layer and drag a dial vertically or use the arrow keys. Echo and Room feed the delay and reverb. Heat saturates the part. Mid drive colors the middle band. Move the Level and Width levers or switch Mono bass and Bit crush on and off.

Choose a bus effect below the dials. The filter sweeps logarithmically in Hz. Set Echo above zero before shaping feedback, tone or stereo ping-pong blend. A rate or tone control needs its processor enabled. Choose **Add linked control** to perform several layers or mix groups at once. Give the control a name, choose each layer or group and effect, and set left and right values. Reverse the endpoints to fade one sound out while another comes in. **Save mappings to song** stores the assignments without changing the mix.

**Record moves** captures held settings and subsequent gestures against the performed bar grid. Switch layers without ending the pass. **Punch in** preserves earlier automation before each control’s first move and after **Finish pass**, or after the selected loop ends. The original pattern keeps its phase. Remove individual punches in the piano roll. With punch off, applying replaces the touched automation lanes. **Replay pass** starts one second before the first move, within the loop. **Return to settings** lets you adjust point density and preview again. **Discard / reset** clears monitoring and the recording.

Each destination holds up to 1,024 points. The source budget includes mappings and recorded data. Point density keeps the first and last points and lets you audition a smaller set before committing. **Apply pass to song** makes one undoable revision. **Save as take** stores the song in the library.

## Group and arrange layers

Under **Mix groups · spaces · master**, name a bus, route lanes into it and draw group automation. Try a bass group with a steady sub, a short midrange attack and a quieter upper texture. In the player, solo the group with the drums and check the spaces around the kick. Lane and group solos combine. Mutes take precedence. Use **Lock all except** in Composer to focus a revision on one group.

In **Piano roll**, choose **Select phrase** or fit a section. Source bars are one-based and inclusive. Compare the melody against a ghost lane. Snap starts to subdivisions of the selected meter or transpose pitched notes by semitone. Changes affect every repeat of the source. MIDI capture maps performed time and pitch back to source bars and clips held notes at section boundaries. **Fit pattern** zooms timed automation to one cycle.

Under **Instrument**, choose **Echo timing**. Fixed timing keeps the original delay. Follow beats with a length of 0.75 for a dotted eighth. Follow bars with 0.1875 to shorten the echo when a four-beat bar becomes three. The engine crossfades the read positions and retains the feedback tail. Delay length tops out at two seconds.

## Shape a sound

Under the piano roll instrument controls, use **Phonemes** to put consonants around a vowel. Consonant length is in seconds. These are synthetic syllables. Route the lane through **Vocoder** on a different layer to articulate a bright, sustained chord. The 16 frequency bands follow the dry source before its effects and fader. Setting source volume to zero keeps the modulation. Setting note gain to zero silences it.

```js
const mouth = note("d3 f3 ~ a3").sound("sawtooth").onset("sh k").vowel("a i").coda("n s").volume(0);
const choir = chord("<Dm7 Bbmaj7>").voicing("d4").sound("sawtooth").vocode("mouth", 0.92).vocair(0.1);
export default song({ bpm: 96, bars: 8 }, { mouth, choir });
```

Choose **modal** under Sound and adjust **Physical models** to hit metal, skin, wood or glass. Strike position, hardness, ring time and inharmonicity shape each new hit. Choose **reed** to vary breath and bore on sustained notes. Try **coin**, **ceramic**, **hollowWood**, **wind** and **syllable** in Load instrument.

Under **Three-band width and drive**, set the two crossover frequencies in Hz. Try lowwidth 0, highwidth 1.3 and middrive 0.35. Bias makes the drive asymmetric, sag reduces drive on loud peaks, and wander varies the tone over time. These controls also work on mix groups. At neutral width and zero drive the three bands reconstruct the input.

### Shape the full mix

Open **Mix groups · spaces · master → Master tone and automation**. The three bands now include lowtrim, midtrim and hightrim in dB on parts, groups and the master. The master stage includes both reverb returns before compression and limiting. Start with lowwidth 0 to center the bass, then adjust lowcross in Hz. Width, trim and drive are independent. Master volume multiplies gain, so a timed volume fade can silence the returns too.

Use **Master automation** to draw a fade or record it during playback. Apply the edit, then save a take. A composer can set static values on the song master and put moves on the final studio line. For example, this eight-bar mix opens the top band and fades through the final bar.

```js
// @synth-studio {"master":{"hightrim":1.5,"automation":{"volume":{"points":[[0,1],[7,1],[8,0]]}}}}
```

## Revise with Composer

The **AI code editor** of a PortOS Synth lane in the DAW has a **Composer** section. Pick a foundation, motif, arrangement or mix pass, or move the direction sliders, which stay automatic until moved. Each **Revise code** click requests one proposal from the chosen model. Try “Answer the two-bar hook an octave lower, then leave a beat of silence.” Expand **Revision input** to inspect what the model will receive.

To limit a revision, choose one track under **Revision target**, lock the tracks to keep, or set a loop on the timeline and check **Revise only bars**. PortOS compiles the lane and the proposal and compares their notes, effects and song settings. **Apply to lane** stays off when the proposal changed something you kept, or does not compile. A shared setting or a sustained note crossing a loop boundary can prevent a limited revision. **Discard proposal** leaves the lane as it was. An applied proposal is one undoable edit.

## Edit without flattening the pattern

- In **Piano roll**, select a lane, layer and note. Change pitch, time, duration or velocity. The inspector applies instrument and effects overrides to the layer. Draw volume, cutoff, delay or room curves or adjust their individual points. Choose **Apply to song** to hear the changes.
- **Sections** uses one-based, inclusive source bars. Name, duplicate and reorder sections, or append a loop. Tempo moves from the first BPM to the ending BPM in per-bar steps. Changing beats stretches each source bar. Section boundaries cut off held notes, while effects can ring across them. The ruler follows the resulting performance. Edit the original notes once to change all their repeats.
- The final `// @synth-studio` line carries visual edits and arrangements. The first `// PortOS mix` line on a non-default take carries the saved faders and intensity. Keep both lines when copying a song. If a source change invalidates a note override, undo it and reset the layer before changing the pattern.

## Work with the visual studio

Select a Synth lane and open **Synth studio** in the Inspector. Add a note, stack another for a chord, or capture a performance from a connected Web MIDI input during playback. Capture writes to the source arrangement and records pitch, velocity, start time and duration. Apply the draft before switching layers or requesting a revision. The source limit includes studio edits.

- **MIDI · import or export .mid** inside a DAW Synth lane's **Synth studio** converts between Standard MIDI Files and Synth source in the browser. Importing a `.mid` file (up to 8 MB) quantizes notes to the chosen grid (`1/4` through `1/32`), creates one part per pitched track with drums combined into a kit, replaces the lane source as one undoable edit, and reports how many parts, bars, and dropped notes resulted. Exporting downloads the lane's compiled score as a `.mid` file with drums on channel 10 once the source compiles. Read-only imported project bundles do not offer MIDI import.
- **Note expression** uses fractions of the note duration. Bend moves in semitones, pressure scales amplitude and brightness moves the filter in octaves. Use note overrides to vary a single attack or timbre. For connected lines, choose legato articulation and raise glide.
- **Instrument** loads a preset or saves one locally. Blend in the second oscillator, tune its interval and fine detune (`detune2`), try sync or ring modulation, draw a band-limited custom cycle, enable filter `keytrack`, or route the independent modulation envelope, LFO (with `lfodelay`) or note pressure to filter, pitch, pulse width (`pw`), resonance or drive. Use a sine carrier for FM. Turn up velocity sensitivity to vary attack, filter and wavetable brightness. Set `vibdelay` to delay vibrato onset on sustained leads.
- **Pitch and formants** control how a note begins. Set scoop in semitones and scooptime in seconds. A negative scoop rises into the note. Choose vowel and vowelto for a transition over voweltime seconds. Throat moves the resonances in semitones while the played note stays in tune.
- **Sampler** accepts local audio up to 32 MiB and two minutes. Microphone capture requires browser support and permission. Root is the MIDI pitch at original speed. Slice with start and end, reverse the slice, or vary grain size and stretch. The browser decodes to 48 kHz mono. The score records the content digest and source kind. Keep an exported original to relink in another browser or after clearing site storage. The server sketch renderer cannot resolve browser samples. Saved audio includes the audible result.
- **Timed automation** takes offsets from the range start in performed bars, starting at zero. Choose a section or enter a range, set Repeat for a recurring pattern, click to place points, zoom and adjust values. Exponential segments require positive values. The Bézier handle controls the outgoing segment. Arm the write fader to capture movement during playback. Timed curves override the simpler whole-song curves inside their range. Drum parameters and unison count take effect on note attacks.
- **Groove** adjusts timing, accent and a phrase crescendo. In **Sections**, transpose a repeated passage and change its dynamics without changing the theme.
- **Mix groups** routes the entire lane through a shared bus. Layer sends go to room and hall before group processing. Group sends use the processed signal. Turn ratio above one for compression, or set duck, duckrelease and duckBy to sidechain the entire group from a trigger track. Set bell frequency, Q and gain for EQ. Width scales the side channel and midgain adjusts the center.
- **Ducking** follows a whole track: every hit on the source dips the part, so give it a track holding only the kick. `.duck()` listens to a track named `kick` unless it names another. Naming a track that does not exist is a compile error. When the default `kick` track is missing the song still plays, and the player and the DAW code panel show a warning.

Room and hall preserve stereo input and each have a predelay in seconds before reflections arrive. Set fade to override the decay time derived from size, raise **mod** for subtle pitch-diffused tails, set **lowcut** in Hz to keep sub-bass out of long spaces, and raise **shimmer** for octave-up harmonic feedback. Parts and mix groups also offer two independent bell EQ bands (`eq` and `eq2`). Enable **True peak limiting** for a 4× estimate of peaks between samples. It costs more CPU and leaves extra headroom for reconstruction.

### Tracks and stems as samples

Open **Piano roll → Sampler → Pick from Library**. Search by title, artist, or filename, preview a track or stem, then choose **Use library sample** and **Apply to song**. Put a C4 note on the sampler layer to play at the source pitch and hold it for the part you want to hear. Start and end select a slice of the clip. Reverse, stretch, and grain shape how it plays.

To vocode a stem, choose a carrier layer from another lane, such as a sustained sawtooth, then click **Use as Vocoder Modulator**. This applies the sampler edits, sets the sampler layer's volume to zero, and routes its audio into the carrier's 16-band vocoder. Hold notes on both lanes over the same passage. The carrier's **Instrument → Vocoder** controls the mix, attack, release, and air.

Synth plays up to the first five minutes of each library file and loads up to ten minutes of distinct samples per score. The score stores the library filename, so the host's browser or an authenticated browser on the tailnet can play it. Keep the named file in the library, or reselect it if the file moves. Headless renders resolve the same library file with FFmpeg on the host and obey the local renderer's existing arrangement limit. Browser-only imports and recordings still need their original browser.

### Optional Chimera vocals

Use **Piano roll → Sampler → Use Chimera voice** to replace a layer's waveform with a sung phrase. Type lyrics and one MIDI pitch for each syllable. For example, try “Sea glass” with `60@.5 57@2`. Omit the length for one beat or enter `0@.5` for a half-beat rest. The phrase keeps its own tempo. Set vibrato in cents. Choose **Apply to song** and play. A mismatch reports how many syllables and notes the renderer counted.

A C4 note triggers the whole phrase at its original pitch. Include the 120 ms pickup and a short release in the note length. A shorter note cuts the phrase. Use separate layers for different lines and repeat trigger notes for repeated lyrics. Each phrase allows 128 events and 60 seconds. For vocoding, select the voice lane as the source on a sustained sawtooth lane. Lower the voice lane's volume to hear the processed sound alone. Its gain still drives the vocoder.

The score stores text and notes, so a browser playing it sends those to the PortOS host. The host renders locally and keeps up to eight recent phrases in memory. A saved WAV plays independently. Local sample imports and microphone recordings stay in their original browser.

To enable this on the host, install Rust with Cargo and run the following as the account running PortOS. The optional [Chimera CLI](https://github.com/jamesondh/chimera-vocal-synth) locates pronunciation dictionaries relative to the build checkout. Leave that checkout in place.

```sh
git clone https://github.com/jamesondh/chimera-vocal-synth.git ~/.portos/chimera-vocal-synth
cd ~/.portos/chimera-vocal-synth
git checkout --detach f462be25751c2471ae0e6e8db2f51964cb44d848
cargo build --locked --release -p chimera-cli
```

## Compare and refine

In the DAW **Mixer** panel, open **Listen & compare** under **Output track**. Load a saved take as A, then another take or a local reference as B. Listen A and Listen B switch between synchronized, loudness-matched signals starting at the playhead. The shorter clip sets the common end.

Measurements use gated K-weighted loudness, a 4× interpolated peak estimate, stereo correlation and approximate band levels. The loudness contour divides the recording into eight intervals. With two audible takes, the difference readout compares band levels after matching integrated loudness and estimates the difference in dynamic range from three-second windows. Local MP4 references work when the browser can decode their audio track. Measurements alone cannot judge the performance.

## Score another workspace

Choose **Compose** on a Music Video shot list or a saved Code Animation production with timed events. Open the offered sketch in the DAW. Hits follow song-relative shot starts or frame-rounded animation events. Synth can follow the full film length. The originating project stays unchanged. Use the saved audio as a separate soundtrack or layer.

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
