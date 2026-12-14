// Music code languages and source limit shared by authoring and route validation.


// Strudel was the first language; Tone.js the second; SuperCollider is rendered server-side (contained, offline; no browser frame) (client/src/components/music/strudelFrame.js
// mounts a frame document per language, same postMessage protocol for both);
// PortOS Synth (`synth`) is our own language and engine (server/lib/songSynth/), compiled the same way and played in an AudioWorklet.
export const MUSIC_CODE_LANGUAGES = Object.freeze(['strudel', 'tonejs', 'supercollider', 'synth']);

// Shared editor/renderer/provenance ceiling. Even as UTF-8 this fits the
// browser-recorded take's multipart field budget. It is not a model output cap.
export const MUSIC_CODE_MAX = 256 * 1024;

// The Synth worker writes one RIFF file with 48 kHz stereo 16-bit PCM.
export const SYNTH_WAV_MAX_BYTES = 0xffffffff + 8;
export const SYNTH_WAV_RATE = 48000;
export const SYNTH_WAV_MAX_SECONDS = Math.round((SYNTH_WAV_MAX_BYTES - 44) / (SYNTH_WAV_RATE * 4));
