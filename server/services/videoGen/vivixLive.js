/**
 * Vivix Streaming Avatar (`vivix-a1-stream`) sessions for the live avatar studio.
 *
 * Contract (docs.vivix.ai Streaming Avatar, read 2026-12-22): `POST /v1/realtime-avatar/sessions`
 * opens a billed session and returns a control WebSocket (`control.url` + `client_secret`) and
 * TRTC room credentials (`delivery.media.trtc`). The browser joins the room to watch and drives the
 * avatar over the control socket; `POST .../sessions/{id}/close` ends billing. The API key stays here:
 * the browser only ever receives that one session's credentials. Vivix documents no download for a
 * session recording, so the studio records the received stream in the browser and saves it with
 * `saveVivixLiveRecording`.
 */

import { rm, mkdtemp } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ServerError } from '../../lib/errorHandler.js';
import { resolveGalleryImage } from '../../lib/pathSafety.js';
import { AAC_ENCODE_ARGS, H264_ENCODE_ARGS, findFfmpeg, runFfmpegProcess } from '../../lib/ffmpeg.js';
import { VIVIX_LIVE_MODEL_ID as VIVIX_LIVE_MODEL } from '../../lib/video/vivixVideoModels.js';
import { getSettings } from '../settings.js';
import { saveUploadedGalleryVideoFile } from '../videoUpload.js';
import { resolveVivixApiKey, uploadVivixAudio, uploadVivixImage, vivixGet, vivixPost } from './vivixApi.js';

// Close an abandoned session (tab closed, network lost) after a minute instead of letting it bill to its cap.
const DISCONNECTED_TIMEOUT_SECONDS = 60;

async function requireKey() {
  const apiKey = resolveVivixApiKey(await getSettings());
  if (!apiKey) throw new ServerError('Add a Vivix API key in Settings → Credentials first', { status: 400, code: 'VIVIX_KEY_MISSING' });
  return apiKey;
}

/** The workspace's voices for the avatar's speech (`GET /v1/voices`). */
export async function listVivixVoices() {
  const data = await vivixGet({ apiKey: await requireKey(), path: '/v1/voices' });
  const voices = Array.isArray(data?.voices) ? data.voices : [];
  return voices
    .filter((voice) => typeof voice?.voice_id === 'string' && voice.voice_id)
    .map((voice) => ({ id: voice.voice_id, name: typeof voice.name === 'string' && voice.name ? voice.name : voice.voice_id, language: typeof voice.language === 'string' ? voice.language : '' }));
}

/** Build the create-session body. Pure, so the request shape is testable without the network. */
export function buildVivixLiveSessionBody({ imageUrl, persona, voiceId, aspectRatio, resolution, maxDurationSeconds }) {
  return {
    model: VIVIX_LIVE_MODEL,
    output: { aspect_ratio: aspectRatio, resolution },
    avatars: [{
      avatar_id: 'portos-avatar',
      persona,
      visual: { source_images: [{ source_image_id: 'portrait', url: imageUrl }], default_source_image_id: 'portrait' },
    }],
    pipeline_config: { tts_config: { tts_voice_id: voiceId } },
    max_duration_seconds: maxDurationSeconds,
    auto_close: { disconnected_timeout_seconds: DISCONNECTED_TIMEOUT_SECONDS, interaction_idle_timeout_seconds: 0 },
    recording_mode: 'off',
  };
}

/** The browser's view of a new session: its id, the control socket and TRTC room credentials. */
export function toClientSession(data) {
  const trtc = data?.delivery?.media?.trtc;
  const control = data?.control;
  if (typeof data?.session_id !== 'string' || typeof control?.url !== 'string' || !control.url.startsWith('wss://')
    || typeof control.client_secret !== 'string' || !trtc || trtc.sdk_app_id == null || typeof trtc.room_id !== 'string'
    || typeof trtc.user_id !== 'string' || typeof trtc.user_sig !== 'string' || typeof trtc.publisher_user_id !== 'string') {
    return null;
  }
  return {
    sessionId: data.session_id,
    status: typeof data.status === 'string' ? data.status : 'created',
    expiresAt: typeof data.expires_at === 'string' ? data.expires_at : null,
    control: { url: control.url, clientSecret: control.client_secret },
    trtc: { sdkAppId: Number(trtc.sdk_app_id), roomId: trtc.room_id, userId: trtc.user_id, userSig: trtc.user_sig, publisherUserId: trtc.publisher_user_id },
  };
}

/** Open a live avatar session from a gallery portrait. Billing starts here. */
export async function startVivixLiveSession({ imageFile, persona, voiceId, aspectRatio, resolution, maxDurationSeconds }) {
  const apiKey = await requireKey();
  const imagePath = resolveGalleryImage(imageFile);
  if (!imagePath) throw new ServerError('Pick a portrait from the gallery', { status: 400, code: 'VIVIX_INPUT_INVALID' });
  const imageUrl = await uploadVivixImage({ apiKey, path: imagePath });
  const data = await vivixPost({
    apiKey, path: '/v1/realtime-avatar/sessions',
    body: buildVivixLiveSessionBody({ imageUrl, persona, voiceId, aspectRatio, resolution, maxDurationSeconds }),
  });
  const session = toClientSession(data);
  if (!session) {
    // An Agora or malformed answer still opened a billed session: close it before refusing.
    if (typeof data?.session_id === 'string') await closeVivixLiveSession(data.session_id).catch(() => {});
    throw new ServerError('Vivix answered without a TRTC stream this player can show', { status: 502, code: 'VIVIX_LIVE_UNSUPPORTED' });
  }
  console.log(`🎭 Vivix live session ${session.sessionId} started (${aspectRatio} ${resolution}, cap ${maxDurationSeconds}s)`);
  return { ...session, maxDurationSeconds, aspectRatio, resolution };
}

/** End a session so it stops billing. */
export async function closeVivixLiveSession(sessionId) {
  const data = await vivixPost({ apiKey: await requireKey(), path: `/v1/realtime-avatar/sessions/${encodeURIComponent(sessionId)}/close` });
  console.log(`🎭 Vivix live session ${sessionId} ${data?.status || 'closing'}`);
  return { sessionId, status: typeof data?.status === 'string' ? data.status : 'closing' };
}

/** Upload performance audio for a scripted line; the avatar sings or speaks it from the returned URL. */
export async function uploadVivixLiveAudio(bytes) {
  return { url: await uploadVivixAudio({ apiKey: await requireKey(), bytes, name: 'performance' }) };
}

/**
 * Save a browser recording of a session into video history as H.264/AAC MP4.
 * The browser records WebM (Chrome) or MP4 (Safari); both are re-encoded so every take plays and edits alike.
 */
export async function saveVivixLiveRecording(tempPath, { sessionId, persona, script, aspectRatio, sourceImageFile } = {}) {
  const bin = await findFfmpeg();
  if (!bin) throw new ServerError('ffmpeg is needed to save a live recording', { status: 503, code: 'FFMPEG_MISSING' });
  const dir = await mkdtemp(join(tmpdir(), 'vivix-live-'));
  try {
    const outPath = join(dir, 'recording.mp4');
    const result = await runFfmpegProcess({
      bin, label: 'vivix-live-recording',
      args: ['-y', '-i', tempPath, ...H264_ENCODE_ARGS, ...AAC_ENCODE_ARGS, '-movflags', '+faststart', outPath],
    });
    if (!result.ok) throw new ServerError(`Could not convert the live recording: ${result.reason}`, { status: 422, code: 'VIVIX_LIVE_RECORDING_INVALID' });
    const generation = {
      modelId: `vivix:${VIVIX_LIVE_MODEL}`,
      ...(sessionId ? { vivixSessionId: sessionId } : {}),
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(sourceImageFile && resolveGalleryImage(sourceImageFile, { mustExist: false }) ? { sourceImageFile } : {}),
    };
    const prompt = [persona ? `Persona: ${persona}` : '', script ? `Script: ${script}` : ''].filter(Boolean).join('\n') || undefined;
    // Published from disk: a long take's MP4 is never buffered in server memory.
    return await saveUploadedGalleryVideoFile(outPath, 'Vivix live avatar', { generationPrompt: prompt, generation });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
