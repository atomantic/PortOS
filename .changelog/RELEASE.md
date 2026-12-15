# Release v6.1.0 - Choir and Console

Released: 2026-12-15

## Highlights

- Write editable sung phrases in Synth's Piano roll with the optional local Chimera voice, and carry them from live playback into exports.
- Shape and perform your mix with live group controls, sidechain ducking, and stereo room and hall effects.

## Added

- Edit lyrics, pitches, timing, voice, tempo, and vibrato for Chimera phrases in **Piano roll → Sampler**. [Chimera setup](https://github.com/atomantic/PortOS/blob/v6.1.0/docs/features/portos-synth.md#optional-chimera-vocals)
- Copy a direct link to a saved Synth take or reopen it from **Tracks → Remix**.
- Combine named remix mappings and punch-ins with beat- or bar-timed echoes, audition and export mix groups, and edit source phrases and MIDI against score sections.
- Map live remix controls to mix groups, choose a sidechain source for each group, and shape layers with a second EQ band, stereo delay, and a pulse waveform on the second oscillator.

## Changed

- Write Synth scores up to 64,000 characters and scan long mixes for true peaks faster, with loudness measurements for individual sections.
- Add motion and octave shimmer to stereo room and hall reverb, and play custom wavetables with less aliasing at high pitches.
- Give coding agents a way to verify which score features the installed Synth supports and guide reference-based scores toward the source's timing, tuning, and dynamics.

## Fixed

- Keep reverb shimmer in tune when summed to mono, remove DC offset from asymmetric saturation, and preserve sidechain timing from muted tracks in exports.
- Use the iOS playback session for Synth and fade live audio smoothly when pausing or resuming.
- Show which note or expression lane needs correction when Synth rejects a curve.
- Refresh open Tabletop games when another tab or a render updates their art.
- Retry a transient Prompt Guard worker failure once and notify eligible reviewers when a pull request review is held.

## Full Changelog

[Compare v6.0.0 and v6.1.0](https://github.com/atomantic/PortOS/compare/v6.0.0...v6.1.0)
