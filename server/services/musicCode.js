/**
 * Code-rendered music: the Music Designer's "Code" engine.
 *
 *   writeMusicCode()       musical description → code the LLM wrote
 *                          (fence-stripped and size-checked).
 *   saveCodeTakeToTrack()  a WAV the browser recorded from that code → the
 *                          shared music library, appended to the track's render
 *                          history as an `engine: 'code'` take.
 *
 * Strudel/Tone.js playback runs in a sandboxed, network-blocked browser iframe
 * (client/src/components/music/strudelFrame.js); SuperCollider uses a contained
 * server renderer. These playback boundaries do not contain authoring: the
 * selected provider or fallback may launch a CLI/TUI agent with host tools.
 * The authoring HTTP entry point therefore requires operator authority.
 *
 * Nothing here runs on its own: every call is driven by an explicit button
 * press in the same request (AI Provider Usage Policy: no cold bootstrap).
 */

import { createHash } from 'node:crypto';
import { CREATIVE_LATITUDE_ADDITION, withCreativeLatitude } from '../lib/creative/creativeLatitude.js';
import { ServerError } from '../lib/errorHandler.js';
import { isNonBlankStr, trimTo } from '../lib/textUtils.js';
import { measureWavAudio, wavDurationMs } from '../lib/wavAudioFile.js';
import { SONG_SYNTH_VERSION } from '../lib/songSynth/songSynthLanguage.js';
import { SONG_SYNTH_REFERENCE } from '../lib/songSynth/songSynthReference.js';
import { isLocalOnlyModel, LOCAL_ONLY_RUN } from '../lib/provider/localOnlyModel.js';
import { open, readFile } from 'node:fs/promises';
import { assertProvider, resolveProviderAndModel, runPromptThroughProvider } from './promptRunner.js';
import * as tracks from './tracks/index.js';
import { readSuperColliderPreview } from './superColliderRender.js';
import { publishMusicTake } from './musicTakePublication.js';
import { MUSIC_CODE_MAX, SYNTH_WAV_RATE } from '../lib/musicCodeLimits.js';
export { MUSIC_CODE_LANGUAGES, MUSIC_CODE_MAX } from '../lib/musicCodeLimits.js';

const CODE_ENGINE = 'code';
const CODE_LANGUAGE_RE = /^[a-z0-9]{1,20}$/;
// Runtimes PortOS ships itself: the server names the version, not the browser.
const PINNED_RUNTIME_VERSIONS = { synth: SONG_SYNTH_VERSION };

/**
 * Provenance for a browser-recorded code take. Absent unless the caller names
 * a language and the accepted source. A runtime PortOS ships (PortOS
 * Synth) records its pinned version, not whatever the browser sent.
 */
function codeTakeProvenance(raw, { durationSec, measured }) {
  if (!raw || typeof raw !== 'object') return undefined;
  const language = typeof raw.language === 'string' ? raw.language.trim() : '';
  const source = typeof raw.source === 'string' ? raw.source : '';
  if (!CODE_LANGUAGE_RE.test(language) || !source.trim() || source.length > MUSIC_CODE_MAX) return undefined;
  const bounded = (value, max) => (Number.isInteger(value) && value >= 0 && value <= max ? value : null);
  return {
    language,
    source,
    sourceHash: createHash('sha256').update(source).digest('hex'),
    seed: bounded(raw.seed, 2 ** 31),
    runtimeVersion: PINNED_RUNTIME_VERSIONS[language]
      ?? String(raw.runtimeVersion || '').trim().slice(0, 40),
    policyVersion: '1',
    settings: {
      durationSec,
      sampleRate: measured?.sampleRate ?? null,
      channels: measured?.channels ?? null,
      tempoBpm: bounded(raw.tempoBpm, 1000),
    },
  };
}

const MAX_DESCRIPTION = 8000;
const MAX_LYRICS = 20000;
const MAX_GUIDANCE = 4000;
const audioReferenceSection = (input) => trimTo(input.audioReference, 4000);
const AUDIO_REFERENCE_LABEL = 'Reference audio measurements (rebuild with Synth instruments; do not load, sample or play the source audio)';

const MAX_SCENE = 20000;

const section = (label, body) => (body ? `\n\n${label}:\n${body}` : '');

// The piece's brief, shared by every language's contract. `scene` is the
// script of an animation the piece scores; `durationSec` is its fixed length.
function briefSections({ description, lyrics, scene, durationSec, guidance, current, audioReference }, synth = false) {
  return [
    section('MUSIC TO WRITE', trimTo(description, MAX_DESCRIPTION) || (scene ? '(score the animation below)' : audioReference ? '(rebuild the arrangement from the measurements below)' : '(none given)')),
    section('ANIMATION THIS SCORES (a soundtrack for the film, not a standalone song: unless the description says otherwise, write sound design synced to what happens on screen, such as whirrs, blips, sweeps, risers and impacts built from synths and noise at the moments they occur, over a musical bed that follows its mood and pacing; nothing is sung)', trimTo(scene, MAX_SCENE)),
    durationSec ? section('LENGTH', synth
      ? `The piece plays for exactly ${durationSec} seconds. Land the ending at ${durationSec}s.`
      : `The piece plays for exactly ${durationSec} seconds. Shape intro, build, peak and ending to fit that length, and land the ending at ${durationSec}s.`) : '',
    section(synth ? 'LYRICS / THEME (sing these with Chimera when requested, otherwise use them as mood guidance)' : 'LYRICS / THEME (mood only; nothing is sung, so instruments carry the melody)', trimTo(lyrics, MAX_LYRICS)),
    section('ADDITIONAL GUIDANCE FROM THE USER', trimTo(guidance, MAX_GUIDANCE)),
    current ? section('CURRENT CODE (revise it per the request above; keep what works, change what is asked)', current) : '',
  ].join('');
}

/** The Strudel writing contract sent to the LLM. */
function buildStrudelPrompt(input) {
  return `You are a composer who writes music as Strudel code (the JavaScript port of TidalCycles, strudel.cc). The code runs in a browser with the @strudel/web bundle and is the whole piece: there is no audio model and no DAW.${briefSections(input)}

Return ONLY the Strudel code: no prose and no markdown fence. It is evaluated exactly like the strudel.cc REPL:
- Set the tempo first with setcps(BPM / 60 / 4), e.g. setcps(0.5) for 120 BPM in 4/4.
- End with ONE pattern expression, usually stack(...) with one layer per part (lead, bass, harmony, drums).
- Double-quoted strings are mini-notation: "c3 e3 g3" steps, "~" rests, "[a b]" subdivides a step, "<a b c>" picks one per cycle, "a*4" repeats, "a!2" duplicates, "a@3" lengthens.
- Pitch: note("c3 eb3 g3") or n("0 2 4 <5 7>").scale("C4:minor"). Chords: note("<[c3,eb3,g3] [ab2,c3,eb3]>").
- Sounds: ONLY these built-in synths exist: "sine", "triangle", "square", "sawtooth", "supersaw", "pulse", the noises "white", "pink", "brown", "crackle", and the synth kick "sbd", PLUS five preloaded local samples: "bd" (kick), "sd" (snare), "hh" (closed hat), "oh" (open hat), and "pluck" (pitched tonal pluck, e.g. s("pluck").note("c3 e3 g3")). Pick one with .s("sawtooth") or s("bd*4"). NO other samples are loaded, so s("piano"), samples(...), URLs, and any other sample name fail. Never load or fetch anything.
- Drums: use the local hits directly (e.g. s("bd*4"), s("~ sd ~ sd"), s("hh*8"), s("~ ~ ~ oh")) or synth drums like s("sbd*4"), s("~ pink ~ pink").decay(.12).sustain(0), and s("white*8").decay(.04).sustain(0).gain(.35).
- Shape sounds with .lpf(), .hpf(), .attack(), .decay(), .sustain(), .release(), .gain(), .pan(), .room(), .delay(), .vowel(); slow or vary with .slow(), .fast(), .every(4, x => x.rev()), .sometimes(...).
- Keep master levels sensible (layer gains around 0.3-0.8).

Compose real music: a memorable melody, a bassline that moves, harmony, and percussion that grooves unless the description asks otherwise. Stay in key, and use "<...>" alternation over several cycles so the piece develops instead of looping one bar.`;
}

/** The Tone.js writing contract sent to the LLM. */
function buildTonejsPrompt(input) {
  return `You are a composer who writes music as plain JavaScript against the Tone.js library (tonejs.github.io/), running against the global \`Tone\`. The code IS the whole piece: there is no audio model and no DAW, and it runs once per play.${briefSections(input)}

Return ONLY the JavaScript: no prose and no markdown fence. Rules for the code:
- The host has already unlocked audio and reset the transport before your code runs; do not call Tone.start().
- Build the graph, schedule the music (Tone.Transport.schedule, Tone.Transport.scheduleRepeat, or a Tone.Part/Tone.Sequence), then call Tone.Transport.start() as the LAST statement so playback actually begins.
- Only these built-in instruments exist, all playable with no external files: Tone.Synth, Tone.AMSynth, Tone.FMSynth, Tone.MonoSynth, Tone.DuoSynth, Tone.PluckSynth, Tone.MembraneSynth (kick/toms), Tone.MetalSynth (hats/cymbals), Tone.NoiseSynth (noise/snare), and Tone.PolySynth(Tone.Synth) (or another synth) for chords. NEVER use Tone.Player, Tone.GrainPlayer, Tone.Sampler, Tone.UserMedia, or any URL/buffer/sample loading — there is no network access and no sample files, so they always fail.
- Shape and route sound with the built-in effects: Tone.Filter, Tone.EQ3, Tone.Distortion, Tone.Chorus, Tone.FeedbackDelay, Tone.Reverb, Tone.Compressor, Tone.Gain, Tone.Panner. Chain with .connect() or .chain(), and end every audible chain with .toDestination().
- Note names are strings like "C3", "Eb4", "G#2"; durations are Tone.js notation like "8n", "4n.", "16t". Use Tone.Time/Tone.Frequency helpers as needed.
- Set the tempo with Tone.Transport.bpm.value = BPM before scheduling.
- Keep levels sensible: set instrument/gain .volume around -12 to -6 dB per layer so a full mix doesn't clip.
- Wrap the whole body in a try/catch only if you need to recover from an error yourself; otherwise let errors propagate so they can be reported.

Compose real music: a memorable melody, a bassline that moves, harmony, and percussion that grooves unless the description asks otherwise. Stay in key, and vary the pattern over multiple bars (with scheduleRepeat callbacks or a Part with several events) so the piece develops instead of looping one bar forever.`;
}

/** The SuperCollider writing contract sent to the LLM (rendered offline by a trusted, contained runner). */
function buildSupercolliderPrompt(input) {
  return `You are a composer who writes music as SuperCollider (sclang) code. The code is the whole piece: it is compiled and rendered OFFLINE by a trusted runner in a sandbox, never played live, and there is no audio model and no DAW.${briefSections(input)}

Return ONLY the sclang code: no prose and no markdown fence. Rules for the code:
- Define instruments with SynthDef(\\name, { |out=0, freq=440, amp=0.2, gate=1| ... }) using ONLY stock UGens (SinOsc, Saw, Pulse, LFTri, WhiteNoise, PinkNoise, RLPF, RHPF, LPF, HPF, EnvGen, Env, Pan2, FreeVerb, CombL, Splay, Mix, ...), finish each with Out.ar(out, signal) in stereo, and register it with .add (e.g. SynthDef(\\lead, { ... }).add;). Give every sustained instrument an envelope that frees it (doneAction: 2), gated by gate when it has one.
- Compose with Pbind/Pseq/Prand/Pwhite/Pn/Ppar patterns on those SynthDefs, using \\dur, \\degree or \\note, \\scale, \\octave and \\amp. Express timing in beats via \\dur; the runner fixes the tempo at 120 BPM. Use finite or long-running patterns; the runner cuts the piece at its length.
- The runner turns your patterns into a bounded offline score (it supplies the length, 48 kHz stereo, and the output file). The LAST expression of the code must be ONE pattern (usually Ppar([...]) layering the parts); the runner renders that value. Do NOT call s.boot, s.record, Server.default, Score.recordNRT, play, or write any file path.
- NEVER use unixCmd, unixCmdGetStdOut, systemCmd, String.runInTerminal, File, Pipe, Document, thisProcess.interpreter.executeFile, load, loadRelative, include, Quarks, SoundFile, Buffer.read or any sample/URL/path loading: there is no filesystem or network access and no sample files, so they always fail.
- Keep levels sensible (per-voice amp around 0.05-0.3) so a full mix does not clip.
- For parts the user can mix individually, end with a top-level Ppar with one independent pattern per part and leave output routing to the host. Give the parts short labels, in order, in a single comment such as // PortOS parts: Pad, Bass, Drums.

Compose real music: a memorable melody, a bassline that moves, harmony, and percussion from synths that grooves unless the description asks otherwise. Stay in key and vary the patterns over several bars so the piece develops instead of looping one bar.`;
}

const SYNTH_COMPOSITION = [
  'For original music, follow the requested form, lane and composition pass. Specific directions take priority. Skip these suggestions for sound effects or matching supplied music.',
  'Build around the strongest idea in the brief. If left open, consider contrasting rhythms or contours and choose one. Give it an accent, rest, turn or landing a listener could remember after one hearing, even on a simple sound. Let supporting parts answer in the gaps. Keep a rhythmic anchor when another part gets busy.',
  'Where the form invites a return, establish the idea before varying it. Keep its identity clear while changing the bass, harmony, register or space around it. For evolving textures, develop the sound itself without forcing a refrain. Make the ending or loop point follow from what came before.',
  'Before returning the module, check the notes and rests for a clear focus, contrast and payoff. Simplify competing parts before adding layers.',
].join('\n');

/** The PortOS Synth writing contract and portable language guide. */
function buildSynthPrompt(input) {
  const error = trimTo(input.compileError, 2000);
  return `You are a composer who writes a song as one JavaScript module in the PortOS Synth language. The host compiles that module and plays it with a built-in synthesizer. Use the supplied score and any measured mix report. Never claim to have listened. Only reuse local sample IDs already in the score.${briefSections(input, true)}${section(AUDIO_REFERENCE_LABEL, audioReferenceSection(input))}${error ? section('COMPILE ERROR (fix this; the last accepted song is still what plays)', error) : ''}

Return ONLY the module: no prose and no markdown fence. The host strips a fence if one is present anyway. Use only imports supported by the existing Synth sandbox.

Use the inline reference as a portable guide. If you already have workspace tools, you may inspect the installed public Synth language, Studio validator, engine and examples under server/lib/songSynth/. Use the existing compiler and Studio validator to verify additional syntax or behavior with a small self-contained fixture. If you lack workspace tools, stick to the inline guide and avoid guessing.

${SONG_SYNTH_REFERENCE}

When matching supplied music, prioritize the source's timing, tuning, dynamics, timbres and rests. Preserve unmetered phrasing and add percussion or quantization only when the source or request calls for it. When reference audio and render tools are available, compare measured onsets, pitch and levels to guide revisions. Name parts clearly and leave enough headroom for the mix.`;
}

const PROMPT_BUILDERS = {
  synth: buildSynthPrompt,
  strudel: buildStrudelPrompt,
  tonejs: buildTonejsPrompt,
  supercollider: buildSupercolliderPrompt,
};

const LANGUAGE_LABELS = { strudel: 'Strudel', tonejs: 'Tone.js', supercollider: 'SuperCollider', synth: 'PortOS Synth' };
// Languages whose compile error rides along on a revision.
const COMPILE_ERROR_LANGUAGES = new Set(['synth']);

const assertWritableLanguage = (language) => {
  if (!PROMPT_BUILDERS[language]) {
    throw new ServerError(`AI code authoring is not available for ${language} yet.`, {
      status: 400,
      code: 'MUSIC_CODE_LANGUAGE_UNSUPPORTED',
    });
  }
};

/** Keep the conditional composition advice identical in the provider input and its preview chip. */
function buildMusicCodePrompt({ language = 'strudel', current, ...input } = {}) {
  assertWritableLanguage(language);
  const buildPrompt = PROMPT_BUILDERS[language];
  const composition = language === 'synth' && ![current, input.compileError, input.scene, input.audioReference].some(isNonBlankStr)
    ? SYNTH_COMPOSITION : '';
  const prompt = buildPrompt({ ...input, current: trimTo(current, MUSIC_CODE_MAX) });
  return { sentPrompt: withCreativeLatitude(prompt + section('ORIGINAL COMPOSITION', composition)), composition };
}

/**
 * What writing the code would send (#11317): the sent prompt, plus everything
 * in it beyond the description as labeled additions. Pure; no provider call.
 */
export function previewMusicCodePrompt(input = {}) {
  const language = input.language ?? 'strudel';
  const { sentPrompt, composition } = buildMusicCodePrompt({ ...input, language });
  const rules = PROMPT_BUILDERS[language]({}).replace(briefSections({}), '');
  const promptAdditions = [
    [CREATIVE_LATITUDE_ADDITION.id, CREATIVE_LATITUDE_ADDITION.label, CREATIVE_LATITUDE_ADDITION.text],
    ['code-rules', `${LANGUAGE_LABELS[language]} writing rules`, rules],
    ['composition', 'Original composition', composition],
    ['animation-script', 'Animation script', trimTo(input.scene, MAX_SCENE)],
    ['length', 'Length', input.durationSec ? `${input.durationSec} seconds` : ''],
    ['lyrics', 'Lyrics / theme', trimTo(input.lyrics, MAX_LYRICS)],
    ['guidance', 'Code guidance', trimTo(input.guidance, MAX_GUIDANCE)],
    ...(language === 'synth' ? [['audio-reference', AUDIO_REFERENCE_LABEL, audioReferenceSection(input)]] : []),
    ['current', 'Current code (revise)', trimTo(input.current, MUSIC_CODE_MAX)],
    ...(COMPILE_ERROR_LANGUAGES.has(language)
      ? [['compile-error', 'Compile error', trimTo(input.compileError, 2000)]]
      : []),
  ].filter(([, , text]) => text).map(([id, label, text]) => ({ id, label, text }));
  return { sentPrompt, promptAdditions };
}

// A reply usually arrives bare, but a fenced block (with or without prose
// around it) is common. Take the first fence's body when there is one.
const FENCE_RE = /```[^\n`]*\n([\s\S]*?)\n?```/;
function extractCode(text) {
  const raw = typeof text === 'string' ? text : '';
  const fenced = raw.match(FENCE_RE);
  return (fenced ? fenced[1] : raw).trim();
}

/**
 * Ask the chosen provider to write the piece as code. `current` (the code in
 * the editor) turns the call into a revision of it. `unattended` runs without
 * tools and without a fallback provider; `localOnly` also stays on this machine.
 */
export async function writeMusicCode({ language = 'strudel', providerId, model, effort, unattended = false, localOnly = false, allowSourceDownload = false, ...brief } = {}) {
  assertWritableLanguage(language);
  if (localOnly && (!providerId || !model)) {
    throw new ServerError('A pinned local model is required.', { status: 409, code: 'MUSIC_CODE_LOCAL_PROVIDER_REQUIRED' });
  }
  const { provider, selectedModel } = await resolveProviderAndModel({ providerId, model });
  assertProvider(provider, { message: 'No AI provider available to write the music code', code: 'NO_PROVIDER' });

  if (localOnly && (!isLocalOnlyModel(provider, selectedModel) || selectedModel !== model)) {
    throw new ServerError('Choose a keyless local API model for the tune.', { status: 409, code: 'MUSIC_CODE_LOCAL_PROVIDER_REQUIRED' });
  }
  const run = await runPromptThroughProvider({
    provider,
    model: selectedModel ?? undefined,
    effort,
    prompt: buildMusicCodePrompt({ ...brief, language }).sentPrompt,
    source: 'music-code',
    ...(unattended ? { allowFallback: false, toolFree: true } : {}),
    ...(localOnly ? LOCAL_ONLY_RUN : {}),
  });

  const code = extractCode(run.text);
  if (!code) {
    throw new ServerError('The AI returned no code. Try rerunning or picking a stronger model.', { status: 502, code: 'MUSIC_CODE_EMPTY' });
  }
  const exceedsEditorLimit = code.length > MUSIC_CODE_MAX;
  if (exceedsEditorLimit && !allowSourceDownload) {
    throw new ServerError(`The AI returned more than ${MUSIC_CODE_MAX} characters of code. Try rerunning or asking for a shorter piece.`, {
      status: 502, code: 'MUSIC_CODE_TOO_LONG',
    });
  }
  const ranModel = run.model ?? selectedModel ?? null;
  console.log(`🎹 Wrote ${language} music code via ${provider.id}/${ranModel || 'default'} (${code.length} chars)`);
  return { language, code, ...(exceedsEditorLimit ? { exceedsEditorLimit } : {}), llm: { provider: run.provider?.id || provider.id, model: ranModel } };
}

// Large uploads stay on disk. Only the Synth worker's exact PCM layout
// is accepted here, so duration can be verified from a fixed-size header.
async function inspectSynthFile({ path, size }) {
  const file = await open(path, 'r');
  const header = Buffer.alloc(44);
  const { bytesRead } = await file.read(header, 0, 44, 0).finally(() => file.close());
  if (bytesRead !== 44 || size <= 44 || size % 4 !== 0
    || header.toString('latin1', 0, 4) !== 'RIFF' || header.readUInt32LE(4) !== size - 8
    || header.toString('latin1', 8, 16) !== 'WAVEfmt ' || header.readUInt32LE(16) !== 16
    || header.readUInt16LE(20) !== 1 || header.readUInt16LE(22) !== 2
    || header.readUInt32LE(24) !== SYNTH_WAV_RATE || header.readUInt32LE(28) !== SYNTH_WAV_RATE * 4
    || header.readUInt16LE(32) !== 4 || header.readUInt16LE(34) !== 16
    || header.toString('latin1', 36, 40) !== 'data' || header.readUInt32LE(40) !== size - 44) {
    throw new ServerError('Expected a complete 48 kHz stereo Synth WAV.', { status: 400, code: 'MUSIC_CODE_TAKE_NOT_WAV' });
  }
  return { durationMs: (size - 44) * 1000 / (SYNTH_WAV_RATE * 4), sampleRate: SYNTH_WAV_RATE, channels: 2 };
}

/**
 * Land a browser-recorded WAV (a Buffer or a staged Synth file) in the shared music library and make
 * it the track's active take.
 */
export async function saveCodeTakeToTrack({
  trackId, wav, wavFile, prompt, title, codeLanguage, codeSource, runtimeVersion, seed, tempoBpm,
}) {
  const staged = wavFile && await inspectSynthFile(wavFile);
  const durationMs = staged?.durationMs ?? wavDurationMs(wav);
  if (!durationMs) {
    throw new ServerError('The take must be a PCM WAV file', { status: 400, code: 'MUSIC_CODE_TAKE_NOT_WAV' });
  }
  const track = await tracks.getTrack(trackId);
  if (!track) throw new ServerError('Track not found', { status: 404, code: 'NOT_FOUND' });

  const durationSec = Math.max(1, Math.round(durationMs / 1000));
  const codeProvenance = codeTakeProvenance({
    language: codeLanguage, source: codeSource, runtimeVersion, seed, tempoBpm,
  }, { durationSec, measured: staged ?? measureWavAudio(wav) });
  const { track: updated, filename } = await publishMusicTake({
    trackId,
    wav,
    wavPath: wavFile?.path,
    take: {
      prompt: prompt || track.prompt,
      engine: CODE_ENGINE,
      durationSec,
      ...(codeProvenance ? { codeProvenance } : {}),
    },
    patch: title ? { title } : {},
  });
  if (!updated) throw new ServerError('Track not found', { status: 404, code: 'NOT_FOUND' });
  console.log(`🎹 Saved code-rendered take (${durationSec}s)`);
  return { track: updated, filename, durationSec };
}

/**
 * Save a finished SuperCollider preview as the track's active take (#9414).
 * The audio is read back from the host-written preview store (never from a
 * container), re-checked as a PCM WAV, and stored with the provenance that
 * reproduces it: language, source, hash, seed, runtime version and settings.
 * Previewing alone never reaches here, so it cannot change a track.
 */
export async function saveSuperColliderTakeToTrack({ trackId, jobId, prompt, title }) {
  const found = await readSuperColliderPreview(jobId);
  if (!found) throw new ServerError('Preview not found or expired. Render it again.', { status: 404, code: 'SUPERCOLLIDER_PREVIEW_NOT_FOUND' });
  if (found.preview.partCount) {
    throw new ServerError('Render a stereo preview before saving a take.', { status: 409, code: 'SUPERCOLLIDER_MIX_PREVIEW' });
  }
  const wav = await readFile(found.wavPath);
  const durationMs = wavDurationMs(wav);
  if (!durationMs) throw new ServerError('The preview is not a PCM WAV file', { status: 400, code: 'MUSIC_CODE_TAKE_NOT_WAV' });

  return publishSuperColliderTake({ trackId, prompt, title, preview: found.preview, durationMs, wav });
}

/** Publish a verified render or a staged stereo bounce through the shared take writer. */
export async function publishSuperColliderTake({ trackId, prompt, title, preview, durationMs, wav, wavPath, partMix }) {
  const track = await tracks.getTrack(trackId);
  if (!track) throw new ServerError('Track not found', { status: 404, code: 'NOT_FOUND' });
  const durationSec = Math.max(1, Math.round(durationMs / 1000));
  const { track: updated, filename } = await publishMusicTake({
    trackId, wav, ...(wavPath ? { wavPath } : {}),
    take: {
      prompt: prompt || track.prompt,
      engine: CODE_ENGINE,
      durationSec,
      codeProvenance: {
        language: preview.language,
        source: preview.source,
        sourceHash: preview.sourceHash,
        seed: preview.seed,
        runtimeVersion: preview.runtime?.version,
        policyVersion: preview.runtime?.policyVersion,
        settings: partMix ? { ...preview.settings, partMix } : preview.settings,
      },
    },
    patch: title ? { title } : {},
  });
  if (!updated) throw new ServerError('Track not found', { status: 404, code: 'NOT_FOUND' });
  console.log(`🎛️ Saved SuperCollider take (${durationSec}s, seed ${preview.seed})`);
  return { track: updated, filename, durationSec };
}
