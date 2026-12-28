/**
 * The DAW-to-Suno loop: record a bounced loop as an audio ingredient, list the
 * Suno songs a session's lanes came from, and send a private Suno request
 * (an ingredient upload through the signed-in PortOS Browser, or a Suno MCP
 * create, cover or extend). The style text sent is composed by the same
 * builder the drawer previews. Nothing here publishes or downloads from Suno.
 */
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { MUSIC_AUDIO_DEMUXERS } from '../../lib/musicFilename.js';
import { decodeAudioToPcm } from '../../lib/audioBeatDsp.js';
import { normalizeSunoSongId, sunoSongUrl } from '../../lib/sunoSong.js';
import { sunoGenerateSchema } from '../../lib/sunoMcpValidation.js';
import { validateRequest } from '../../lib/validateRequest.js';
import {
  DAW_SUNO_INGREDIENT_MAX_SEC, DAW_SUNO_INGREDIENT_MIN_SEC, DAW_SUNO_STYLE_MAX, composeDawSunoStyle, dawSunoChips,
} from '../../lib/daw/dawSunoPrompt.js';
import { getDawSession, patchDawSession } from './index.js';
import { resolveDawAudio } from './importTrack.js';
import { getTrack } from '../tracks/index.js';

const MAX_INGREDIENTS = 64;
const MAX_SONG_IDS = 24;
// −60 dBFS: a bounce of muted or empty lanes carries nothing for Suno to follow.
const SILENT_PEAK = 0.001;
// Encoder padding may lengthen an MP3 bounce by a frame or two.
const LENGTH_TOLERANCE_SEC = 0.1;

const fail = (message, status, code) => new ServerError(message, { status, code });

async function measureIngredient(audioFilename) {
  const path = await resolveDawAudio(audioFilename);
  const decoded = await decodeAudioToPcm(path, {
    inputFormat: MUSIC_AUDIO_DEMUXERS[extname(audioFilename).toLowerCase()], maxDurationSec: DAW_SUNO_INGREDIENT_MAX_SEC + 1,
  });
  if (!decoded) throw fail('Could not decode the bounced ingredient with FFmpeg', 422, 'DAW_INGREDIENT_DECODE');
  let peak = 0;
  for (const sample of decoded.samples) peak = Math.max(peak, Math.abs(sample));
  return { seconds: decoded.samples.length / decoded.sampleRate, peak };
}

export async function prepareDawIngredient(sessionId, { audioFilename, range, laneIds }) {
  const session = await getDawSession(sessionId);
  if (laneIds.some((id) => !session.lanes.some((lane) => lane.id === id))) {
    throw fail('Requested lane is missing from the session', 400, 'VALIDATION_ERROR');
  }
  const { seconds, peak } = await measureIngredient(audioFilename);
  if (seconds < DAW_SUNO_INGREDIENT_MIN_SEC - LENGTH_TOLERANCE_SEC || seconds > DAW_SUNO_INGREDIENT_MAX_SEC + LENGTH_TOLERANCE_SEC) {
    throw fail(`The bounced ingredient runs ${seconds.toFixed(1)} s; Suno takes ${DAW_SUNO_INGREDIENT_MIN_SEC} to ${DAW_SUNO_INGREDIENT_MAX_SEC} s`, 422, 'DAW_INGREDIENT_LENGTH');
  }
  if (peak < SILENT_PEAK) throw fail('The bounced ingredient is silent. Unmute or select lanes that play in the loop range.', 422, 'DAW_INGREDIENT_SILENT');
  const ingredient = { id: `ingredient-${randomUUID()}`, audioFilename, range, laneIds, target: 'suno', createdAt: new Date().toISOString() };
  await patchDawSession(sessionId, (current) => {
    if (current.ingredients.length >= MAX_INGREDIENTS) {
      throw fail(`A session keeps at most ${MAX_INGREDIENTS} ingredients. Remove an older one first.`, 409, 'DAW_INGREDIENTS_FULL');
    }
    return { ingredients: [...current.ingredients, ingredient] };
  });
  console.log(`🎛️ DAW ingredient recorded: ${seconds.toFixed(1)} s from ${laneIds.length} lane(s)`);
  return ingredient;
}

/** The Suno songs this session's clips were imported from, for a Suno MCP cover or extension. */
export async function dawSunoSources(sessionId) {
  const session = await getDawSession(sessionId);
  const tracks = new Map();
  const songs = new Map();
  for (const lane of session.lanes) {
    for (const clip of lane.clips) {
      if (!clip.sourceTrackId) continue;
      if (!tracks.has(clip.sourceTrackId)) tracks.set(clip.sourceTrackId, await getTrack(clip.sourceTrackId));
      const track = tracks.get(clip.sourceTrackId);
      const take = clip.sourceRenderId
        ? track?.renders?.find((render) => render.id === clip.sourceRenderId)
        : track?.renders?.find((render) => render.audioFilename === clip.audioFilename);
      const sunoSongId = normalizeSunoSongId(take?.sunoSongId);
      if (sunoSongId && !songs.has(sunoSongId)) songs.set(sunoSongId, { sunoSongId, laneId: lane.id, laneName: lane.name, title: track.title });
    }
  }
  return { songs: [...songs.values()] };
}

function mcpRequest({ mode, submissionId, sourceSunoSongId, continueAt, title }, style, lyrics) {
  const shared = { submissionId, lyrics, ...(title ? { title } : {}) };
  if (mode === 'mcp-create') return { ...shared, operation: 'create', prompt: style, ...(lyrics ? {} : { instrumental: true }) };
  return {
    ...shared, operation: mode === 'mcp-cover' ? 'cover' : 'extend', id: sourceSunoSongId, style,
    ...(mode === 'mcp-extend' ? { continueAt } : {}),
  };
}

async function recordSubmission(sessionId, ingredientId, { style, submissionId, songIds }) {
  let recorded = null;
  await patchDawSession(sessionId, (current) => ({
    ingredients: current.ingredients.map((ingredient) => {
      if (ingredient.id !== ingredientId) return ingredient;
      const merged = [...new Set([...(ingredient.songIds ?? []), ...songIds])].slice(-MAX_SONG_IDS);
      recorded = { ...ingredient, target: 'suno', style, submissionId, songIds: merged, externalSongId: songIds[0] };
      return recorded;
    }),
  }));
  return recorded;
}

const songLinks = (ids) => ids.map((id) => ({ id, songUrl: sunoSongUrl(id) }));
const inFlight = new Set();

export async function submitDawSuno(sessionId, input) {
  const session = await getDawSession(sessionId);
  const ingredient = input.ingredientId ? session.ingredients.find((candidate) => candidate.id === input.ingredientId) : null;
  if (input.ingredientId && !ingredient) throw fail('DAW ingredient not found', 404, 'NOT_FOUND');
  const style = composeDawSunoStyle({ stylePrompt: input.stylePrompt, chips: dawSunoChips(session, ingredient?.laneIds), chipIds: input.chipIds });
  if (!style) throw fail('Write a style prompt or keep a session chip switched on', 400, 'VALIDATION_ERROR');
  if (style.length > DAW_SUNO_STYLE_MAX) {
    throw fail(`The style sent would be ${style.length} characters; Suno takes at most ${DAW_SUNO_STYLE_MAX}`, 422, 'DAW_SUNO_PROMPT_TOO_LONG');
  }
  const lyrics = input.lyrics?.trim() ? input.lyrics : undefined;
  // An explicit retry of an upload that already made drafts returns them instead of spending credits again.
  if (ingredient?.submissionId === input.submissionId && ingredient.songIds?.length) {
    return { songs: songLinks(ingredient.songIds), style: ingredient.style, ingredient, reused: true };
  }
  if (inFlight.has(input.submissionId)) throw fail('This Suno request is already being sent', 409, 'DAW_SUNO_BUSY');
  inFlight.add(input.submissionId);
  try {
    let songIds;
    if (input.mode === 'browser-upload') {
      const { submitSunoIngredientDraft } = await import('../sunoBrowser/ingredientUpload.js');
      songIds = await submitSunoIngredientDraft({ audioPath: await resolveDawAudio(ingredient.audioFilename), style, lyrics, title: input.title });
    } else {
      const { submitSunoSong } = await import('../sunoMcp/music.js');
      const { songs } = await submitSunoSong(validateRequest(sunoGenerateSchema, mcpRequest(input, style, lyrics)));
      songIds = songs.map((song) => song.id);
    }
    const recorded = ingredient ? await recordSubmission(sessionId, ingredient.id, { style, submissionId: input.submissionId, songIds }) : null;
    console.log(`🎛️ DAW Suno ${input.mode} sent: ${songIds.length} private draft(s)`);
    return { songs: songLinks(songIds), style, ingredient: recorded };
  } finally {
    inFlight.delete(input.submissionId);
  }
}
