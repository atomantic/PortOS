// Host-control endpoints for the optional local Voice Call avatar, its frame stream, and the
// avatar library (the shared Avatars collection plus this install's channel assignments).
import express, { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { validateRequest } from '../lib/validateRequest.js';
import { getAvatarStatus, manageAvatar, renderAvatar, renderAvatarIdle } from '../services/voice/avatarRuntime.js';
import { callableRuntimeStatus, installCallableRuntime, readCallableAsset, removeCallableRuntime } from '../services/voice/callableRuntime.js';
import { MAX_AVATAR_WAV_BYTES } from '../lib/uploadLimits.js';
import {
  voiceAvatarAddSchema, voiceAvatarChannelParamsSchema, voiceAvatarChannelPatchSchema, voiceAvatarChannelsSchema, voiceAvatarCommandSchema, voiceAvatarFilenameParamsSchema,
  voiceAvatarIdleSchema, voiceAvatarWaveSchema,
} from '../lib/voice/voiceValidation.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { addAvatar, getAvatarLibrary, removeAvatar, updateAvatarChannel, updateAvatarChannels } from '../services/voice/avatarLibrary.js';

function streamFrames(res, run) {
  const stop = new AbortController();
  const close = () => stop.abort();
  res.once('close', close);
  const safeEnd = () => {
    if (res.destroyed || res.writableEnded) return;
    try {
      res.end();
    } catch {
      res.destroy();
    }
  };
  const onFrame = (frame) => {
    if (stop.signal.aborted || res.destroyed || res.writableEnded) return;
    const line = JSON.stringify(frame) + '\n';
    try {
      if (!res.headersSent) res.set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      // Rendering must never delay voice playback or buffer unbounded frames for a slow client.
      if (!res.write(line) && res.writableLength > 512 * 1024) {
        stop.abort();
        safeEnd();
      }
    } catch {
      stop.abort();
      res.destroy();
    }
  };
  return run({ onFrame, signal: stop.signal }).then(safeEnd, (error) => {
    if (!res.headersSent && !stop.signal.aborted && !res.destroyed) throw error;
    safeEnd();
  }).finally(() => {
    res.off('close', close);
  });
}

const withoutCustomPrompt = (channel) => {
  const { customPrompt: _private, ...agent } = channel.agent ?? {};
  return { ...channel, agent };
};

const router = Router();
router.get('/callable/status', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await callableRuntimeStatus());
}));
router.post('/callable/install', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(emptyQuerySchema, req.body ?? {});
  res.json(await installCallableRuntime());
}));
router.delete('/callable', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await removeCallableRuntime());
}));
async function callableAsset(req, res) {
  validateRequest(emptyQuerySchema, req.query);
  const name = [req.params.dir, req.params.subdir, req.params.name].filter(Boolean).join('/');
  const data = await readCallableAsset(name);
  // The privileged application fetches verified bytes, never executable URLs.
  // nosniff also prevents a same-origin script tag from executing these files.
  res.set({
    'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
  });
  res.send(data);
}
router.get('/callable/assets/:dir/:name', asyncHandler(callableAsset));
router.get('/callable/assets/:dir/:subdir/:name', asyncHandler(callableAsset));
router.get('/status', asyncHandler(async (_req, res) => { res.json(await getAvatarStatus()); }));
router.post('/runtime', asyncHandler(async (req, res) => {
  const { action } = validateRequest(voiceAvatarCommandSchema, req.body);
  res.json(await manageAvatar(action));
}));
router.get('/library', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const library = await getAvatarLibrary();
  // Open pages use the portraits and channel names; the persona's free text stays with operators.
  res.set('Cache-Control', 'private, no-store')
    .json(requestHasHostControl(req) ? library : { ...library, channels: library.channels.map(withoutCustomPrompt) });
}));
router.post('/library', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { filename } = validateRequest(voiceAvatarAddSchema, req.body);
  res.json(await addAvatar(filename));
}));
router.delete('/library/:filename', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { filename } = validateRequest(voiceAvatarFilenameParamsSchema, req.params);
  res.json(await removeAvatar(filename));
}));
router.put('/channels', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await updateAvatarChannels(validateRequest(voiceAvatarChannelsSchema, req.body)));
}));
router.patch('/channels/:index', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { index } = validateRequest(voiceAvatarChannelParamsSchema, req.params);
  res.json(await updateAvatarChannel(index, validateRequest(voiceAvatarChannelPatchSchema, req.body)));
}));
router.post('/frames', express.raw({ type: 'audio/wav', limit: MAX_AVATAR_WAV_BYTES, inflate: false }), asyncHandler(async (req, res) => {
  const wav = validateRequest(voiceAvatarWaveSchema, req.body);
  await streamFrames(res, options => renderAvatar(wav, options));
}));
router.post('/idle', asyncHandler(async (req, res) => {
  const { stage } = validateRequest(voiceAvatarIdleSchema, req.body ?? {});
  await streamFrames(res, options => renderAvatarIdle({ ...options, stage }));
}));

export default router;
