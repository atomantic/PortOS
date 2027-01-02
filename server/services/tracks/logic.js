/**
 * Music tracks — shared mutation logic (backend-agnostic).
 *
 * The file backend (file.js) and the PostgreSQL backend (db.js) both import the
 * sanitizer + record builders from here so the two backends can never drift.
 * This module has NO I/O — pure functions only. Mirrors `services/albums/
 * logic.js` with track-specific fields.
 *
 * A Track is a single song/recording — standalone or part of an album:
 *   - title         — track title
 *   - albumId       — FK to the owning album (`album-…`), or '' for a single
 *   - artistId      — FK to the performing artist (`artist-…`), or '' for none
 *   - artist        — denormalized artist name (renders before the artist syncs)
 *   - concept       — short creative brief captured by the stepped music designer
 *   - lyrics        — full lyrics (also the conditioning text for lyric-aware
 *                     generators like Ace-Step)
 *   - prompt        — the text/style prompt used (or to use) for generation
 *   - engine        — music-gen engine id the audio came from (e.g. 'acestep'),
 *                     or '' for an uploaded track
 *   - modelId       — model within that engine, or ''
 *   - durationSec   — clip length in seconds, or null
 *   - audioFilename — the music-library filename under data/music/ (the bytes),
 *                     or '' when no audio is attached yet — the ACTIVE render's
 *                     pointer; `engine`/`modelId`/`durationSec` mirror its metadata
 *   - renders       — the full render history (every generated/uploaded take), so
 *                     the studio can show each render as a card and re-select an
 *                     earlier one. Each entry is `{ id, audioFilename, prompt,
 *                     authoredPrompt, lyrics, instrumentalOnly, engine,
 *                     modelId, executionProfile, source, sunoSongId?, durationSec,
 *                     createdAt, codeProvenance?, rating?, note?, title?, ratedAt? }`.
 *                     `rating` ('up' | 'down' | null), `note` and `title` are the
 *                     owner's, present once set; `ratedAt` is when the rating or note last changed. `sunoSongId` is the Suno
 *                     song a take came from (a lower-cased UUID); the page link
 *                     is derived from it and never stored. `codeProvenance` (#9414) is
 *                     present only on a server-rendered code take: `{ language,
 *                     source, sourceHash, seed, runtimeVersion, policyVersion,
 *                     settings }`. `source` is the take's provenance when it
 *                     did not come from a local engine — `'upload'` (a plain
 *                     file), `'suno'` (audio exported from Suno and imported by
 *                     hand), `'youtube'` (the YouTube audio import) — or '' when
 *                     unrecorded (generated takes and pre-provenance renders). The
 *                     top-level `audioFilename`/`engine`/`modelId`/`durationSec`
 *                     point at whichever render is currently ACTIVE (selected).
 *   - chiptuneScore / chiptunePrompt — the LLM-composed looping 8-bit score
 *                     and the brief it was composed from (#2911), or null / ''
 *   - waveSketch / waveSketchPrompt — the Music Designer's LLM-painted
 *                     canvas (v2, lib/paintedCanvas.js, #8464) or a legacy v1
 *                     drawn sketch (lib/waveSketch.js), and the description it
 *                     came from (#8376), or null / ''
 *
 * Tracks are `db-primary` (PostgreSQL `tracks` table). The audio bytes live in
 * the shared music library (services/pipeline/musicLibrary.js, `data/music/`);
 * a track stores only the filename pointer. The storage layer is federation-
 * ready and federates across peers via the per-record peer-sync pipeline
 * (`record kind: track`, sync category: tracks). Audio bytes ride the asset
 * manifest as `music` assets.
 */

import { MUSIC_CODE_MAX, SYNTH_WAV_MAX_SECONDS } from '../../lib/musicCodeLimits.js';
import { compareNewerWins } from '../../lib/lwwTimestamp.js';
import { stampRestoredRecord } from '../../lib/peer/restoredRecordStamp.js';
import { sanitizeChiptuneScore } from '../../lib/chiptuneScore.js';
import { normalizeWaveSketch } from '../../lib/waveSketch.js';
import { normalizeSunoSongId } from '../../lib/sunoSong.js';
import { isNonBlankStr, isStr, trimTo } from '../../lib/textUtils.js';
import { partMixSchema } from '../../lib/superColliderValidation.js';
import { promptAdditionsSchema } from '../../lib/modelInput.js';
import { TITLE_MAX, ALBUM_ID_MAX, ARTIST_ID_MAX, ARTIST_NAME_MAX, CONCEPT_MAX, LYRICS_MAX, PROMPT_MAX, ENGINE_MAX, MODEL_ID_MAX, EXECUTION_PROFILE_MAX, AUDIO_FILENAME_MAX, RENDER_ID_MAX, RENDER_SOURCE_MAX, RENDERS_MAX, RENDER_NOTE_MAX, RENDER_RATINGS } from '../../lib/trackLimits.js';
import { DURATION_MIN_SEC, DURATION_MAX_SEC } from '../../lib/trackLimits.js';
export { RENDER_SOURCES, DURATION_MIN_SEC, DURATION_MAX_SEC } from '../../lib/trackLimits.js';
export { TITLE_MAX, ALBUM_ID_MAX, ARTIST_ID_MAX, ARTIST_NAME_MAX, CONCEPT_MAX, LYRICS_MAX, PROMPT_MAX, ENGINE_MAX, MODEL_ID_MAX, EXECUTION_PROFILE_MAX, AUDIO_FILENAME_MAX, RENDER_ID_MAX, RENDER_SOURCE_MAX, RENDERS_MAX, RENDER_NOTE_MAX, RENDER_RATINGS };

export { TRACK_ID_RE } from '../../lib/trackLimits.js';

// Render provenance slug (see `source` above). A lowercase slug rather than a
// closed enum so a later import source is a value, not a sanitizer change; the
// routes that WRITE a source validate it against the sources they support.
const RENDER_SOURCE_RE = /^[a-z0-9-]{1,40}$/;

const RENDER_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function sanitizeDuration(v, engine) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const s = Math.round(v);
  if (s < DURATION_MIN_SEC || s > (engine === 'code' ? SYNTH_WAV_MAX_SECONDS : DURATION_MAX_SEC)) return null;
  return s;
}

// Deterministic id for a render synthesized from a legacy single-pointer track
// (audio attached before the render-history field existed). The DB read path
// re-sanitizes on every read, so a fresh `randomUUID` here would mint a new id
// each read — derive a STABLE id from the audio filename instead (already unique
// per render: `music-gen-<uuid>.wav` for generated, the upload basename else).
function legacyRenderId(audioFilename) {
  const slug = String(audioFilename).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 72);
  return `r-${slug}`.slice(0, RENDER_ID_MAX);
}

const CODE_LANGUAGE_RE = /^[a-z0-9]{1,20}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const posInt = (v, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : null);

/**
 * A code-rendered take's reproducibility record (#9414): the language and exact
 * source that produced the audio, its SHA-256, the seed, the runtime that
 * rendered it and the render settings. Returns null unless the language and
 * source are usable, so a malformed value never half-persists.
 */
function sanitizeCodeProvenance(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!isStr(raw.language) || !CODE_LANGUAGE_RE.test(raw.language)) return null;
  if (!isStr(raw.source) || !raw.source.trim() || raw.source.length > MUSIC_CODE_MAX) return null;
  const settings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
  const isSuperCollider = raw.language === 'supercollider';
  const partMix = isSuperCollider && partMixSchema.safeParse(settings.partMix);
  return {
    language: raw.language,
    source: raw.source,
    sourceHash: isStr(raw.sourceHash) && SHA256_RE.test(raw.sourceHash) ? raw.sourceHash : '',
    seed: posInt(raw.seed, 2 ** 31),
    runtimeVersion: trimTo(raw.runtimeVersion, 40),
    policyVersion: trimTo(String(raw.policyVersion ?? ''), 40),
    settings: {
      durationSec: posInt(settings.durationSec, raw.language === 'synth' ? SYNTH_WAV_MAX_SECONDS : DURATION_MAX_SEC),
      sampleRate: posInt(settings.sampleRate, 384000),
      channels: posInt(settings.channels, 64),
      tempoBpm: isSuperCollider && Number.isFinite(settings.tempoBpm) && settings.tempoBpm >= 40 && settings.tempoBpm <= 240
        ? settings.tempoBpm : posInt(settings.tempoBpm, 1000),
      ...(partMix?.success ? { partMix: partMix.data } : {}),
    },
  };
}

/** The owner's per-take judgement. A key is present only once it was set, so a clear survives sync. */
export const TAKE_ANNOTATIONS = Object.freeze(['rating', 'note', 'title']);

function sanitizeAnnotations(raw) {
  return {
    // null = the thumb was cleared; an unknown value counts as never set.
    ...(raw.rating === null || RENDER_RATINGS.includes(raw.rating) ? { rating: raw.rating } : {}),
    ...(isStr(raw.note) ? { note: raw.note.slice(0, RENDER_NOTE_MAX) } : {}),
    ...(isStr(raw.title) ? { title: trimTo(raw.title, TITLE_MAX) } : {}),
    ...(isStr(raw.ratedAt) && Number.isFinite(Date.parse(raw.ratedAt)) ? { ratedAt: raw.ratedAt } : {}),
  };
}

/**
 * Normalize one render-history entry. Returns null for a non-object or an entry
 * without usable audio bytes (a render with no audioFilename is meaningless and
 * dropped — same drop-on-floor contract as sanitizeTrack). The id falls back to
 * a deterministic filename-derived id so re-sanitizing on read stays stable.
 */
export function sanitizeRender(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const audioFilename = trackAudioFilename(raw.audioFilename);
  if (!audioFilename) return null;
  const id = isStr(raw.id) && RENDER_ID_RE.test(raw.id) ? raw.id : legacyRenderId(audioFilename);
  const codeProvenance = sanitizeCodeProvenance(raw.codeProvenance);
  const additions = promptAdditionsSchema.safeParse(raw.promptAdditions);
  const lyricAdditions = promptAdditionsSchema.safeParse(raw.lyricAdditions);
  const sentLyrics = typeof raw.sentLyrics === 'string' && raw.sentLyrics.length <= LYRICS_MAX + 1000
    ? { sentLyrics: raw.sentLyrics, ...(lyricAdditions.success && lyricAdditions.data ? { lyricAdditions: lyricAdditions.data } : {}) }
    : {};
  // Optional provenance on new local audio takes. Keep the exact caption,
  // including whitespace and the directive beyond the authored 8,000-char cap.
  const sent = typeof raw.sentPrompt === 'string' && raw.sentPrompt.length <= 20000
    ? { sentPrompt: raw.sentPrompt, ...(additions.success && additions.data ? { promptAdditions: additions.data } : {}) }
    : {};
  const sunoSongId = normalizeSunoSongId(raw.sunoSongId);
  return {
    id,
    audioFilename,
    prompt: trimTo(raw.prompt, PROMPT_MAX),
    authoredPrompt: trimTo(raw.authoredPrompt, PROMPT_MAX),
    lyrics: isStr(raw.lyrics) ? raw.lyrics.slice(0, LYRICS_MAX) : '',
    // null means a legacy/uploaded render never recorded the choice. Preserve
    // that sentinel so remixing cannot infer vocal intent from empty lyrics.
    instrumentalOnly: typeof raw.instrumentalOnly === 'boolean' ? raw.instrumentalOnly : null,
    engine: trimTo(raw.engine, ENGINE_MAX),
    modelId: trimTo(raw.modelId, MODEL_ID_MAX),
    executionProfile: trimTo(raw.executionProfile, EXECUTION_PROFILE_MAX),
    source: isStr(raw.source) && RENDER_SOURCE_RE.test(raw.source) ? raw.source : '',
    ...(sunoSongId ? { sunoSongId } : {}),
    durationSec: sanitizeDuration(raw.durationSec, raw.engine),
    createdAt: isStr(raw.createdAt) && raw.createdAt ? raw.createdAt : new Date().toISOString(),
    ...(codeProvenance ? { codeProvenance } : {}),
    ...sent,
    ...sentLyrics,
    ...sanitizeAnnotations(raw),
  };
}

// De-dup a render list by id (first wins) so a hand-edited record or a sync
// merge can't accumulate duplicate cards.
function dedupRenders(renders) {
  const seen = new Set();
  const out = [];
  for (const r of renders) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}

/**
 * Normalize a raw track record into the canonical stored shape. Returns null for
 * a non-object or a record without a usable id/title (drop-on-floor contract).
 */
export function sanitizeTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!isStr(raw.id) || !raw.id) return null;
  const title = trimTo(raw.title, TITLE_MAX);
  if (!title) return null;
  const createdAt = isStr(raw.createdAt) ? raw.createdAt : new Date().toISOString();
  const updatedAt = isStr(raw.updatedAt) ? raw.updatedAt : createdAt;
  const deleted = raw.deleted === true;
  const lyrics = isStr(raw.lyrics) ? raw.lyrics.slice(0, LYRICS_MAX) : '';
  const prompt = isStr(raw.prompt) ? raw.prompt.slice(0, PROMPT_MAX) : '';
  const engine = trimTo(raw.engine, ENGINE_MAX);
  const modelId = trimTo(raw.modelId, MODEL_ID_MAX);
  const durationSec = sanitizeDuration(raw.durationSec, raw.engine);
  // Empty string = no audio attached yet; never null so the shape is stable.
  const audioFilename = trimTo(raw.audioFilename, AUDIO_FILENAME_MAX);

  // Render history. Sanitize + de-dup + cap (newest kept). A legacy single-
  // pointer track (audio but no render array) is BACKFILLED with one synthesized
  // render from its top-level gen metadata — deterministic id + the track's own
  // createdAt, so re-sanitizing on every DB read stays stable (no drift, no new
  // id each read). New writes persist the backfilled array, healing the record.
  let renders = Array.isArray(raw.renders)
    ? dedupRenders(raw.renders.map(sanitizeRender).filter(Boolean)).slice(-RENDERS_MAX)
    : [];
  if (renders.length === 0 && audioFilename) {
    renders = [{
      id: legacyRenderId(audioFilename),
      audioFilename,
      prompt,
      authoredPrompt: prompt,
      lyrics,
      instrumentalOnly: null,
      engine,
      modelId,
      executionProfile: '',
      source: '',
      durationSec,
      createdAt,
    }];
  }

  return {
    id: raw.id,
    ...(isNonBlankStr(raw.bundledByPeerId) ? { bundledByPeerId: raw.bundledByPeerId } : {}),
    title,
    albumId: trimTo(raw.albumId, ALBUM_ID_MAX),
    artistId: trimTo(raw.artistId, ARTIST_ID_MAX),
    artist: trimTo(raw.artist, ARTIST_NAME_MAX),
    concept: isStr(raw.concept) ? raw.concept.slice(0, CONCEPT_MAX) : '',
    lyrics,
    prompt,
    engine,
    modelId,
    durationSec,
    audioFilename,
    renders,
    // Chiptune score (#2911): null = no score; an invalid stored/synced value
    // also normalizes to null (sentinel rule — absent and invalid collapse to
    // "no score", never to a half-valid object the renderer would trip on).
    chiptuneScore: sanitizeChiptuneScore(raw.chiptuneScore),
    chiptunePrompt: trimTo(raw.chiptunePrompt, PROMPT_MAX),
    // Drawn wave sketch (#8376): same sentinel rule — null = no drawing, and an
    // invalid stored/synced value normalizes to null rather than a sketch the
    // synth would trip on.
    waveSketch: normalizeWaveSketch(raw.waveSketch),
    waveSketchPrompt: trimTo(raw.waveSketchPrompt, PROMPT_MAX),
    createdAt,
    updatedAt,
    deleted,
    deletedAt: deleted && isStr(raw.deletedAt) && raw.deletedAt.trim() ? raw.deletedAt : null,
  };
}

/**
 * The picker-sized projection of a track: only what a track chooser labels and
 * plays (`GET /api/tracks`). Fed either a full record (file backend)
 * or the handful of JSONB fields the PostgreSQL backend selects, and applies the
 * same normalization as `sanitizeTrack` so both views agree on every shared field.
 * Returns null for a row `sanitizeTrack` would drop (no id or title).
 */
export function summarizeTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!isStr(raw.id) || !raw.id) return null;
  const title = trimTo(raw.title, TITLE_MAX);
  if (!title) return null;
  const audioFilename = trimTo(raw.audioFilename, AUDIO_FILENAME_MAX);
  const matches = Array.isArray(raw.renders)
    ? raw.renders.filter(take => take?.audioFilename === audioFilename)
    : [raw.activeTake].filter(take => take?.audioFilename === audioFilename);
  // Match the actual selected audio, never the date of an unrelated newest take.
  const take = trackAudioFilename(audioFilename) && matches.length === 1 ? matches[0] : null;
  const created = take && isStr(take.createdAt) && Number.isFinite(Date.parse(take.createdAt)) ? take.createdAt : '';
  const takeTitle = trimTo(take?.title, TITLE_MAX);
  const sunoSongId = take?.source === 'suno' ? normalizeSunoSongId(take.sunoSongId) : null;
  const updatedAt = isStr(raw.updatedAt) && Number.isFinite(Date.parse(raw.updatedAt)) ? raw.updatedAt : '';
  return {
    id: raw.id,
    title,
    artist: trimTo(raw.artist, ARTIST_NAME_MAX),
    durationSec: sanitizeDuration(raw.durationSec, raw.engine),
    audioFilename,
    createdAt: isStr(raw.createdAt) ? raw.createdAt : '',
    ...(updatedAt ? { updatedAt } : {}),
    ...(take && (created || takeTitle || sunoSongId) ? { activeTake: {
      audioFilename, ...(created ? { createdAt: created } : {}), ...(takeTitle ? { title: takeTitle } : {}),
      ...(sunoSongId ? { source: 'suno', sunoSongId } : {}),
    } } : {}),
  };
}

/** Characters of lyrics a ⌘K search row carries; the search reads no more of a long lyric sheet. */
export const TRACK_SEARCH_LYRICS_MAX = 4000;

/** Search-only projection of a track: the summary fields plus bounded lyric text. */
export function trackSearchRow(raw) {
  const summary = summarizeTrack(raw);
  if (!summary) return null;
  const { id, title, artist, createdAt } = summary;
  return { id, title, artist, createdAt, lyrics: isStr(raw.lyrics) ? raw.lyrics.slice(0, TRACK_SEARCH_LYRICS_MAX) : '' };
}

/**
 * DAW project-browser projection of a track: summary fields plus engine,
 * updatedAt, renderCount, and newest valid code take language (no renders or source).
 */
export function dawTrackSummary(raw) {
  const summary = summarizeTrack(raw);
  if (!summary) return null;
  const { activeTake: _activeTake, ...pickerFields } = summary;
  const codeLanguage = isStr(raw.codeLanguage) && CODE_LANGUAGE_RE.test(raw.codeLanguage) ? raw.codeLanguage : '';
  return {
    ...pickerFields,
    engine: trimTo(raw.engine, ENGINE_MAX),
    updatedAt: isStr(raw.updatedAt) && raw.updatedAt ? raw.updatedAt : summary.createdAt,
    renderCount: Number.isInteger(raw.renderCount) && raw.renderCount >= 0 ? raw.renderCount : 0,
    codeLanguage,
  };
}

/**
 * Code-song picker projection row: normalizes the seven scalar fields returned
 * by `GET /api/tracks/code-songs` without reading `codeProvenance.source`.
 */
export function codeSongRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!isStr(raw.trackId) || !raw.trackId) return null;
  const language = isStr(raw.language) && CODE_LANGUAGE_RE.test(raw.language) ? raw.language : '';
  if (!language) return null;
  const audioFilename = trackAudioFilename(raw.audioFilename);
  if (!audioFilename) return null;
  const renderId = isStr(raw.renderId) && RENDER_ID_RE.test(raw.renderId)
    ? raw.renderId
    : legacyRenderId(audioFilename);
  const isSuperCollider = language === 'supercollider';
  const tempoBpm = isSuperCollider && typeof raw.tempoBpm === 'number' && Number.isFinite(raw.tempoBpm) && raw.tempoBpm >= 40 && raw.tempoBpm <= 240
    ? raw.tempoBpm : posInt(raw.tempoBpm, 1000);
  const settingsDurationSec = posInt(raw.settingsDurationSec, language === 'synth' ? SYNTH_WAV_MAX_SECONDS : DURATION_MAX_SEC);
  return {
    trackId: raw.trackId,
    renderId,
    title: trimTo(raw.title, TITLE_MAX),
    language,
    tempoBpm: tempoBpm ?? null,
    durationSec: sanitizeDuration(raw.durationSec, raw.engine) ?? settingsDurationSec ?? null,
    savedAt: isStr(raw.savedAt) ? raw.savedAt : '',
  };
}

/**
 * Shared music library naming projection: only track-level audioFilename/title/artist/durationSec
 * and render-level audioFilename/title/durationSec.
 */
export function trackLibraryNameRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = trimTo(raw.title, TITLE_MAX);
  if (!title) return null;
  const renders = Array.isArray(raw.renders)
    ? raw.renders.flatMap((take) => {
      if (!take || typeof take !== 'object') return [];
      const audioFilename = trackAudioFilename(take.audioFilename);
      if (!audioFilename) return [];
      return [{
        audioFilename,
        title: trimTo(take.title, TITLE_MAX),
        durationSec: sanitizeDuration(take.durationSec, take.engine),
      }];
    })
    : [];
  return {
    title,
    artist: trimTo(raw.artist, ARTIST_NAME_MAX),
    audioFilename: trimTo(raw.audioFilename, AUDIO_FILENAME_MAX),
    durationSec: sanitizeDuration(raw.durationSec, raw.engine),
    renders,
  };
}

/**
 * Rated-takes projection row: normalizes the 14 fields returned by
 * `GET /api/tracks?view=takes` without reading full track records or unrated takes.
 */
export function ratedTakeRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!isStr(raw.trackId) || !raw.trackId) return null;
  const trackTitle = trimTo(raw.trackTitle, TITLE_MAX);
  if (!trackTitle) return null;
  const audioFilename = trackAudioFilename(raw.audioFilename);
  if (!audioFilename) return null;
  if (!isStr(raw.rating) || !RENDER_RATINGS.includes(raw.rating)) return null;
  const renderId = isStr(raw.renderId) && RENDER_ID_RE.test(raw.renderId) ? raw.renderId : legacyRenderId(audioFilename);
  return {
    trackId: raw.trackId,
    renderId,
    trackTitle,
    artist: trimTo(raw.artist, ARTIST_NAME_MAX),
    title: trimTo(raw.title, TITLE_MAX),
    rating: raw.rating,
    note: isStr(raw.note) ? raw.note.slice(0, RENDER_NOTE_MAX) : '',
    style: trimTo(raw.style, PROMPT_MAX),
    lyrics: isStr(raw.lyrics) ? raw.lyrics.slice(0, LYRICS_MAX) : '',
    source: isStr(raw.source) && RENDER_SOURCE_RE.test(raw.source) ? raw.source : '',
    engine: trimTo(raw.engine, ENGINE_MAX),
    durationSec: sanitizeDuration(raw.durationSec, raw.engine),
    audioFilename,
    createdAt: isStr(raw.createdAt) ? raw.createdAt : '',
  };
}

/**
 * The bare music-library filename for a track's audio (already a basename), or
 * null when no audio is attached. Tracks store the filename directly (not a
 * URL), so this is mostly an existence/trim guard for the asset pipeline.
 */
export function trackAudioFilename(audioFilename) {
  const name = trimTo(audioFilename, AUDIO_FILENAME_MAX);
  if (!name) return null;
  // Defense-in-depth: never let a path-ish value through as an asset basename.
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return null;
  return name;
}

/** Build a fresh track record from create input. */
export function buildTrackRecord(input, { id, now }) {
  return sanitizeTrack({
    id,
    title: input.title,
    albumId: input.albumId || '',
    artistId: input.artistId || '',
    artist: input.artist || '',
    concept: input.concept || '',
    lyrics: input.lyrics || '',
    prompt: input.prompt || '',
    engine: input.engine || '',
    modelId: input.modelId || '',
    durationSec: input.durationSec ?? null,
    audioFilename: input.audioFilename || '',
    renders: Array.isArray(input.renders) ? input.renders : [],
    createdAt: now,
    updatedAt: now,
    deleted: false,
    deletedAt: null,
  });
}

/**
 * Build a render-history entry from generation/upload metadata. The caller
 * supplies a unique `id` and `now` timestamp so this stays pure (no crypto/clock
 * I/O in logic.js). Returns null when there's no audio filename (sanitizeRender
 * contract).
 */
export function makeRender(input, { id, now } = {}) {
  return sanitizeRender({ ...input, id, createdAt: now });
}

/**
 * Compute the patch that makes `renderId` the ACTIVE render — copy its audio
 * pointer + gen metadata to the top level. Returns null if the render isn't in
 * the history. Deliberately does NOT touch the user-authored `prompt`/`lyrics`
 * (those are the editable source of the next generation, independent of which
 * past render is selected for playback).
 */
export function selectRenderPatch(current, renderId) {
  const r = (current?.renders || []).find((x) => x.id === renderId);
  if (!r) return null;
  return { audioFilename: r.audioFilename, engine: r.engine, modelId: r.modelId, durationSec: r.durationSec };
}

/**
 * Compute the patch that changes one take's rating, note or name. Only keys
 * present in `changes` overwrite; `rating: null` and `''` clear. Returns null if
 * the render isn't in the history. A change to the rating or note stamps
 * `ratedAt`, so taste learning sees a new judgement of an old take as new.
 */
export function annotateRenderPatch(current, renderId, changes, at = new Date().toISOString()) {
  const renders = current?.renders || [];
  if (!renders.some((x) => x.id === renderId)) return null;
  const set = Object.fromEntries(TAKE_ANNOTATIONS.filter((key) => changes[key] !== undefined).map((key) => [key, changes[key]]));
  if (changes.rating !== undefined || changes.note !== undefined) set.ratedAt = at;
  return { renders: renders.map((x) => (x.id === renderId ? { ...x, ...set } : x)) };
}

/**
 * Compute the patch that removes `renderId` from the history. When the removed
 * render was the active one, re-point the active fields at the newest remaining
 * render (or clear them when none remain). Returns null if the render isn't in
 * the history. The audio bytes are left in the shared library (may be shared).
 */
export function deleteRenderPatch(current, renderId) {
  const renders = current?.renders || [];
  const removed = renders.find((x) => x.id === renderId);
  if (!removed) return null;
  const next = renders.filter((x) => x.id !== renderId);
  const patch = { renders: next };
  if (removed.audioFilename === current.audioFilename) {
    // Re-point the active fields at the newest remaining take (reusing the same
    // mirror that selectRenderPatch applies), or clear them when none remain.
    const newest = next.length ? next[next.length - 1] : null;
    Object.assign(
      patch,
      newest
        ? selectRenderPatch({ renders: next }, newest.id)
        : { audioFilename: '', engine: '', modelId: '', durationSec: null },
    );
  }
  return patch;
}

// The user-authored fields a partial patch may overwrite. `id`, the LWW/
// tombstone trio, and `createdAt` are server-owned / structural. `renders` is
// server-managed (generate/upload/select/delete-render routes set it); the
// generic create/patch route schemas omit it so a client can't inject history.
const PATCHABLE = [
  'title', 'albumId', 'artistId', 'artist', 'concept', 'lyrics', 'prompt', 'engine', 'modelId', 'durationSec', 'audioFilename', 'renders',
  'chiptuneScore', 'chiptunePrompt', 'waveSketch', 'waveSketchPrompt',
];

/**
 * LWW merge decision for one incoming track record against the local copy.
 * Mirrors mergeAlbumRecord. Returns `{ next, inserted, remoteWins, changed }`.
 */
export function mergeTrackRecord(local, remoteRaw, { bundledByPeerId } = {}) {
  // Only the admitted envelope can establish provenance. A track's wire fields
  // cannot grant its sender authority over later project bundles.
  const remote = sanitizeTrack({ ...remoteRaw, bundledByPeerId });
  if (!remote) return { next: null, inserted: false, remoteWins: false, changed: false };
  if (!local) return { next: remote, inserted: true, remoteWins: true, changed: true };
  const remoteWins = compareNewerWins(remote.updatedAt, local.updatedAt);
  let next = remoteWins ? remote : local;
  if (!remoteWins && local.bundledByPeerId && !bundledByPeerId) {
    const { bundledByPeerId: _supplier, ...directlySynced } = local;
    next = directlySynced;
  }
  // Absent-vs-cleared (#2911, per the AGENTS.md merge convention): a payload
  // from a chiptune-unaware (≤v2) peer lacks the chiptune KEYS entirely, while
  // a v3 peer that intentionally cleared the score sends `chiptuneScore: null`
  // explicitly. Sanitizing collapses both to null, so gate on key presence in
  // the RAW payload — a winning key-absent remote must not erase the local
  // composition. (The sender-ahead direction is already version-gated; this
  // covers the accepted sender-behind direction.)
  if (remoteWins && next === remote) {
    const carry = {};
    if (!('concept' in remoteRaw) && local.concept) carry.concept = local.concept;
    if (!('chiptuneScore' in remoteRaw) && local.chiptuneScore) carry.chiptuneScore = local.chiptuneScore;
    if (!('chiptunePrompt' in remoteRaw) && local.chiptunePrompt) carry.chiptunePrompt = local.chiptunePrompt;
    // Same for the drawn wave sketch (#8376): a ≤v6 peer's payload lacks the keys.
    if (!('waveSketch' in remoteRaw) && local.waveSketch) carry.waveSketch = local.waveSketch;
    if (!('waveSketchPrompt' in remoteRaw) && local.waveSketchPrompt) carry.waveSketchPrompt = local.waveSketchPrompt;
    // A sender-behind peer may edit the track while omitting caption
    // provenance from its existing takes. Carry only matching take ids; never
    // resurrect a take that the incoming record deliberately deleted.
    const localTakes = new Map((local.renders || []).map((take) => [take.id, take]));
    carry.renders = remote.renders.map((take) => {
      const previous = localTakes.get(take.id);
      return {
        ...take,
        ...(!('sentPrompt' in take) && typeof previous?.sentPrompt === 'string'
          ? { sentPrompt: previous.sentPrompt, ...(previous.promptAdditions ? { promptAdditions: previous.promptAdditions } : {}) } : {}),
        ...(!('sentLyrics' in take) && typeof previous?.sentLyrics === 'string'
          ? { sentLyrics: previous.sentLyrics, ...(previous.lyricAdditions ? { lyricAdditions: previous.lyricAdditions } : {}) } : {}),
        // An older peer's render has no Suno song id. Keep the local one on a take it still has.
        ...(!('sunoSongId' in take) && previous?.sunoSongId ? { sunoSongId: previous.sunoSongId } : {}),
        // Same for the rating, note and name (a current peer sends a clear as null or '').
        ...Object.fromEntries(TAKE_ANNOTATIONS
          .filter((key) => !(key in take) && previous && key in previous)
          .map((key) => [key, previous[key]])),
      };
    }).map((take) => {
      if ('ratedAt' in take) return take;
      // A ≤v14 peer sends no `ratedAt`. A judgement it changed is dated by its winning
      // record's edit; an unchanged one keeps the local stamp.
      const previous = localTakes.get(take.id);
      const judged = (previous?.rating ?? null) !== (take.rating ?? null) || (previous?.note ?? '') !== (take.note ?? '');
      if (judged) return { ...take, ratedAt: remote.updatedAt };
      return previous?.ratedAt ? { ...take, ratedAt: previous.ratedAt } : take;
    });
    next = stampRestoredRecord('track', { ...remote, ...carry }, remote);
  }
  const changed = JSON.stringify(next) !== JSON.stringify(local);
  return { next, inserted: false, remoteWins, changed };
}

/**
 * Apply a partial patch onto an existing record. Only keys PRESENT in `patch`
 * overwrite — absent preserves, present-empty clears (per AGENTS.md). Bumps
 * updatedAt.
 */
export function applyTrackPatch(current, patch = {}) {
  const next = { ...current };
  for (const key of PATCHABLE) {
    if (key in patch) next[key] = patch[key];
  }
  next.updatedAt = new Date().toISOString();
  return sanitizeTrack(next);
}
