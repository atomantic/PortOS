/** Client API for Pipeline voices, narration, music, and audio cues. */

import { request } from './apiCore.js';
import { buildFormData } from './apiImageVideo.js';

// ---- Audio stage ----
// Flat list of every voice the active engines expose, namespaced as
// `engine:voiceName` (e.g. `kokoro:af_bella`, `piper:lessac-medium`). The
// character voice picker + per-line override picker pull from this single
// list so a new engine surfaces in every consumer with one server-side edit.
// Silent — VoicePicker owns its own inline error UI.
export const listPipelineTtsVoices = () => request('/pipeline/tts/voices', { silent: true });

// Audition a voice — returns the rendered WAV as an ArrayBuffer so callers
// can feed it to `playWav` from voiceClient. Optional `text` overrides the
// server-side default preview line. Silent — VoicePicker owns its own
// inline error toast.
export const previewPipelineTtsVoice = (voiceId, text) =>
  request('/pipeline/tts/preview', {
    method: 'POST',
    body: JSON.stringify(text ? { voiceId, text } : { voiceId }),
    responseType: 'arraybuffer',
    silent: true,
  });

// Narrate manuscript prose for read-aloud proofing (#1304). Splits the text
// into sentence segments, synthesizes each via the local TTS engines, and
// returns `{ segments: [{ index, text, start, end, filename, durationMs,
// readability }], voiceId, engine }` so the manuscript editor can play a
// karaoke-style read-along. Non-destructive. `options` lets the caller opt into
// silent mode when it owns its own error UI.
export const narratePipelineProse = (text, voiceId, options = {}) =>
  request('/pipeline/tts/narrate', {
    method: 'POST',
    body: JSON.stringify(voiceId ? { text, voiceId } : { text }),
    ...options,
  });

// Per-segment narration review (#10258). Re-render one sentence (fresh audio +
// spoken-text check) and re-score its heard text against an accepted spelling.
export const rerenderNarrationSegment = (text, voiceId, expectedSpeech, options = {}) =>
  request('/pipeline/tts/narrate/segment', {
    method: 'POST',
    body: JSON.stringify({ text, ...(voiceId ? { voiceId } : {}), ...(expectedSpeech ? { expectedSpeech } : {}) }),
    ...options,
  });
export const acceptNarrationSegmentSpeech = (text, heard, expectedSpeech, options = {}) =>
  request('/pipeline/tts/narrate/segment', {
    method: 'PATCH',
    body: JSON.stringify({ text, heard, expectedSpeech }),
    ...options,
  });

// Walks storyboards.scenes[].dialogue and populates stages.audio.lines[].
// Pass { force: true } to replace existing lines wholesale (server defaults
// to a 409 when lines[] is already populated so a stray click can't wipe
// manual edits).
export const extractPipelineAudioLines = (issueId, { force } = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/audio/extract-lines`, {
    method: 'POST',
    body: JSON.stringify({ force }),
    ...options,
  });

// Render one VO line. Voice resolution priority (server-side): explicit
// voiceId body param > line.voiceIdOverride > character.voiceId > system
// default. Returns { issue, stage, lineIdx, filename, engine, voiceId }.
export const renderPipelineAudioLine = (issueId, lineIdx, { voiceId } = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/audio/lines/${encodeURIComponent(lineIdx)}/render`, {
    method: 'POST',
    body: JSON.stringify({ voiceId }),
    ...options,
  });

// Per-line edit (text or voice override). Narrow patch shape — the server
// merges against the freshest persisted record inside the per-issue write
// queue so two simultaneous blurs against different lines can't clobber.
export const patchPipelineAudioLine = (issueId, lineIdx, patch, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/audio/lines/${encodeURIComponent(lineIdx)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
    ...options,
  });

// ---- Music library (Phase 4c) ----
export const listPipelineMusicLibrary = (options = {}) =>
  request('/pipeline/audio/music-library', options);

// request() now detects FormData bodies and lets the browser set the multipart
// boundary automatically — no need to bypass it. Accept `options` so callers
// with their own error UI can pass `{ silent: true }`.
export const uploadPipelineMusicTrack = (issueId, file, { label } = {}, options = {}) =>
  request(
    `/pipeline/issues/${encodeURIComponent(issueId)}/stages/audio/music/upload`,
    { method: 'POST', body: buildFormData({ track: file, label }), ...options },
  );

export const attachPipelineMusicTrack = (issueId, { trackFilename, label } = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/audio/music/attach`, {
    method: 'POST',
    body: JSON.stringify({ trackFilename, label }),
    ...options,
  });

export const detachPipelineMusicTrack = (issueId, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/audio/music`, {
    method: 'DELETE',
    ...options,
  });

// Library deletes do NOT auto-purge issue references — by design, so the
// user sees the broken playback and re-picks rather than the library
// silently rewriting issue state.
export const deletePipelineMusicTrack = (filename, options = {}) =>
  request(`/pipeline/audio/music-library/${encodeURIComponent(filename)}`, {
    method: 'DELETE',
    ...options,
  });

// ---- Local-OSS music generation (Phase 4c.2) ----

// Available local music backends + whether each opt-in runtime is installed.
// Returns { engines: [{ id, name, models, defaultModelId, defaultDurationSec,
// minDurationSec, maxDurationSec, ready }], defaultEngine, ... } — the default
// engine's fields are also flattened to the top level for back-compat. A
// per-engine `ready=false` → show that engine's install hint, not the prompt.
export const listPipelineMusicGenerators = (options = {}) =>
  request('/pipeline/audio/music/generators', options);

// Queue a background track and attach it on completion. Returns { jobId }.
export const generatePipelineMusic = (issueId, { prompt, engine, durationSec, modelId } = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/audio/music/generate`, {
    method: 'POST',
    body: JSON.stringify({ prompt, engine, durationSec, modelId }),
    ...options,
  });

// ---- Whole-episode audio cues (issue #863) ----

// Derive the per-arc cue list from the episode's own beats + storyboard scene
// order and flip audioMode to 'generated'. Already-rendered cue audio is
// carried forward by label. Pass { force: true } to replace an existing
// cues[] (server 409s otherwise). Returns
// { issue, stage, cues, cueCount, runId, providerId, model }.
export const generatePipelineAudioCues = (issueId, { engine, providerOverride, modelOverride, force } = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/audio/cues/generate`, {
    method: 'POST',
    body: JSON.stringify({ engine, providerOverride, modelOverride, force }),
    ...options,
  });

// Queue one cue. Returns { jobId }.
export const renderPipelineAudioCue = (issueId, cueIdx, { engine, durationSec, modelId } = {}, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/audio/cues/${encodeURIComponent(cueIdx)}/render`, {
    method: 'POST',
    body: JSON.stringify({ engine, durationSec, modelId }),
    ...options,
  });

export const renderPipelineAudioCueBatch = (issueId, cues, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/audio/cues/render`, {
    method: 'POST',
    body: JSON.stringify({ cues }),
    ...options,
  });

export const patchPipelineAudioCuePrompt = (issueId, cueIdx, prompt, options = {}) =>
  request(`/pipeline/issues/${encodeURIComponent(issueId)}/stages/audio/cues/${encodeURIComponent(cueIdx)}/prompt`, {
    method: 'PATCH',
    body: JSON.stringify({ prompt }),
    ...options,
  });

// Render local dialogue and audition saved project mixes.
// Render shared local dialogue and audition saved project mixes.

export const renderVoiceOverLines = (lines, { regenerateId, inspect, ...options } = {}) => request('/pipeline/tts/voice-over', {
  ...options, method: 'POST', body: JSON.stringify({ lines, regenerateId, inspect }),
});
export function previewVoiceOverMix(tool, id, startSec, options = {}) {
  const body = JSON.stringify({ startSec });
  if (tool === 'music-video') {
    return request(`/music-video/${encodeURIComponent(id)}/voice-over/preview`, { ...options, method: 'POST', responseType: 'blob', body });
  }
  return request(`/creative-director/${encodeURIComponent(id)}/voice-over/preview`, { ...options, method: 'POST', responseType: 'blob', body });
}
