/**
 * Voice Call avatar library: the portraits in the fixed Avatars media collection and the
 * transceiver channels each one is assigned to.
 *
 * Storage: avatars are images in the `avatars` media collection, so they federate through
 * the `mediaCollections` sync category (records plus image bytes) like any other collection.
 * Channel assignments are machine-local settings (`settings.voiceAvatarChannels`): each
 * install picks which shared avatar answers on which of its channels, and what agent
 * (voice, LLM and persona overrides, see lib/voice/channels.js) speaks there.
 */

import { join } from 'node:path';
import { access, readFile } from 'node:fs/promises';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS } from '../../lib/fileUtils.js';
import { mergeChannelAgentPatch, VOICE_CHANNELS_SETTINGS_KEY, normalizeChannels as normalizeChannelRecord } from '../../lib/voice/channels.js';
import { isRigCamera, sameRigCamera } from '../../lib/voice/riggedAvatar.js';
import { getSettings, updateSettingsWith } from '../settings.js';
import { emitToOperators } from '../socketIo.js';
import { describeHumanoidVoiceRig, requireHumanoidVoiceRigAsset, requireVoiceRigAsset } from './riggedAvatarAsset.js';
import { ERR_DUPLICATE, ERR_NOT_FOUND, itemKey } from '../mediaCollections/collectionStore.js';
import { addItem, removeItem } from '../mediaCollections/collectionEdits.js';
import { AVATAR_COLLECTION_ID, findOrCreateAvatarCollection } from '../mediaCollections/ownerAdapters.js';

const SETTINGS_KEY = VOICE_CHANNELS_SETTINGS_KEY;
const PORTRAIT_EDGE = 512;
// Bounds the bytes decoded into a portrait; generated stills are far smaller.
const MAX_PORTRAIT_SOURCE_BYTES = 40 * 1024 * 1024;

const isSafeFilename = (value) => typeof value === 'string' && value.length > 0 && value.length <= 255
  && !/[\\/\0]/.test(value) && value !== '.' && value !== '..';

/** Normalize a stored channels record; anything malformed falls back per field. */
export const normalizeChannels = (raw) => normalizeChannelRecord(raw, { isSafeFilename });

const readChannels = async () => normalizeChannels((await getSettings())?.[SETTINGS_KEY]);

const announce = () => emitToOperators('voice:avatar:library:changed');

// Keep the chosen zoom and portrait-relative pan as a rebuilt head moves.
// Reproject from the saved crop each time so repeated reads cannot accumulate drift.
function reframeCrop(camera, base, current) {
  if (!base || !current || sameRigCamera(base, current)) return camera;
  const scale = current.height / base.height;
  const projected = {
    height: camera.height * scale,
    target: current.target.map((v, i) => v + (camera.target[i] - base.target[i]) * scale),
  };
  return isRigCamera(projected) ? projected : camera;
}

/** The Avatars collection's images (newest first) plus this install's channel assignments. */
export async function getAvatarLibrary() {
  const collection = await findOrCreateAvatarCollection();
  const avatars = collection.items
    .filter((item) => item.kind === 'image' && isSafeFilename(item.ref))
    .sort((a, b) => String(b.addedAt).localeCompare(String(a.addedAt)))
    .map((item) => ({ filename: item.ref, addedAt: item.addedAt }));
  const { active, channels } = await readChannels();
  const byId = new Map();
  const resolved = await Promise.all(channels.map(async channel => {
    const id = channel.rig?.humanoidAvatarId;
    if (!id) return channel;
    if (!byId.has(id)) byId.set(id, describeHumanoidVoiceRig(id));
    const { backend, portraitCamera, ...metadata } = await byId.get(id);
    const { cameraBase, ...rig } = channel.rig;
    if (cameraBase) rig.camera = reframeCrop(rig.camera, cameraBase, portraitCamera);
    if (portraitCamera && (backend === 'mpfb2' || backend === 'metahuman')) rig.portraitCamera = portraitCamera;
    return { ...channel, rig: { ...rig, ...metadata } };
  }));
  return { collectionId: collection.id, collectionName: collection.name, avatars, active, channels: resolved };
}

/** Replace the channel assignments and/or the active channel. */
export async function updateAvatarChannels(patch) {
  await updateSettingsWith(async (settings) => {
    const current = normalizeChannels(settings[SETTINGS_KEY]);
    const next = normalizeChannels({
      active: patch.active ?? current.active,
      channels: patch.channels ? await Promise.all(patch.channels.map((entry, i) => validatedRigChannel(current.channels[i], entry))) : current.channels,
    });
    return { ...settings, [SETTINGS_KEY]: next };
  });
  announce();
  return getAvatarLibrary();
}

const requireChannelRig = (rig) => rig.humanoidAvatarId
  ? requireHumanoidVoiceRigAsset(rig.humanoidAvatarId)
  : requireVoiceRigAsset(rig.mediaKey);

async function validatedRigChannel(channel, patch) {
  const next = { ...channel, ...patch };
  // Replacing the source portrait must not silently leave a previous face on air.
  if (Object.hasOwn(patch, 'avatar') && patch.avatar !== channel.avatar && !Object.hasOwn(patch, 'rig')) {
    next.rig = null;
    if (next.renderer === 'rigged') next.renderer = 'auto';
  }
  if (patch.rig) {
    if (patch.rig.sourceAvatar !== next.avatar) throw new ServerError('The source portrait changed. Select the rig for the current portrait.', { status: 409, code: 'VOICE_RIG_SOURCE' });
    const { portraitCamera, revision } = await requireChannelRig(patch.rig);
    if (patch.rig.humanoidAvatarId && patch.rig.camera && isRigCamera(portraitCamera)) {
      // A full library edit can echo a crop from an earlier build. Preserve
      // the original framing through round-trips, even after multiple rebuilds.
      const saved = channel.rig;
      const echoed = patch.rig.revision && patch.rig.humanoidAvatarId === saved?.humanoidAvatarId
        && (patch.rig.revision !== revision || sameRigCamera(patch.rig.camera, reframeCrop(saved.camera, saved.cameraBase, portraitCamera)));
      next.rig = echoed
        ? { ...patch.rig, camera: saved.camera, cameraBase: saved.cameraBase }
        : { ...patch.rig, cameraBase: portraitCamera };
    }
  }
  if (next.renderer === 'rigged' && !next.rig) {
    if (patch.rig === null && !Object.hasOwn(patch, 'renderer')) next.renderer = 'auto';
    else throw new ServerError('Choose a compatible rig before enabling Rigged 3D.', { status: 422, code: 'VOICE_RIG' });
  }
  if (patch.renderer === 'rigged' && !patch.rig) await requireChannelRig(next.rig);
  return next;
}

/**
 * Edit one channel in place. Merging inside the settings write, and merging `agent` field
 * by field, keeps overlapping edits to different channels or fields from overwriting each other.
 */
export async function updateAvatarChannel(index, patch) {
  await updateSettingsWith(async (settings) => {
    const current = normalizeChannels(settings[SETTINGS_KEY]);
    const { agent, ...fields } = patch;
    const channels = await Promise.all(current.channels.map((channel, i) => (i !== index ? channel : validatedRigChannel(channel, {
      ...fields,
      ...(agent !== undefined && { agent: mergeChannelAgentPatch(channel.agent, agent) }),
    }))));
    return { ...settings, [SETTINGS_KEY]: normalizeChannels({ ...current, channels }) };
  });
  announce();
  return getAvatarLibrary();
}

/** File an existing gallery image into the Avatars collection. Idempotent. */
export async function addAvatar(filename) {
  if (!isSafeFilename(filename)) throw new ServerError('Invalid image file name', { status: 400, code: 'VALIDATION_ERROR' });
  await access(join(PATHS.images, filename)).catch((error) => {
    if (error.code === 'ENOENT') throw new ServerError('That image is not in the gallery', { status: 404, code: 'NOT_FOUND' });
    throw error;
  });
  await findOrCreateAvatarCollection();
  await addItem(AVATAR_COLLECTION_ID, { kind: 'image', ref: filename }).catch((error) => {
    if (error?.code !== ERR_DUPLICATE) throw error;
  });
  announce();
  return getAvatarLibrary();
}

/** Remove an image from the Avatars collection (the gallery image stays) and clear its channels. */
export async function removeAvatar(filename) {
  if (!isSafeFilename(filename)) throw new ServerError('Invalid image file name', { status: 400, code: 'VALIDATION_ERROR' });
  await removeItem(AVATAR_COLLECTION_ID, itemKey({ kind: 'image', ref: filename })).catch((error) => {
    if (error?.code !== ERR_NOT_FOUND) throw error;
  });
  await updateSettingsWith((settings) => {
    const current = normalizeChannels(settings[SETTINGS_KEY]);
    if (!current.channels.some((channel) => channel.avatar === filename)) return settings;
    const channels = current.channels.map((channel) => (channel.avatar === filename ? {
      ...channel, avatar: null, rig: null,
      ...(channel.renderer === 'rigged' && { renderer: 'auto' }),
    } : channel));
    return { ...settings, [SETTINGS_KEY]: { ...current, channels } };
  });
  announce();
  return getAvatarLibrary();
}

/** The active channel's avatar filename, or null for the bundled default portrait. */
export async function getActiveAvatarFilename() {
  const { active, channels } = await readChannels();
  return channels[active]?.avatar ?? null;
}

/**
 * The active avatar as a 512px square JPEG for AvatarForcing, or null for the bundled
 * portrait. A missing (not yet synced) or undecodable image also falls back to null so
 * the call keeps a face.
 */
export async function loadAvatarPortrait(filename) {
  if (!isSafeFilename(filename)) return null;
  const bytes = await readFile(join(PATHS.images, filename)).catch(() => null);
  if (!bytes || bytes.length > MAX_PORTRAIT_SOURCE_BYTES) return null;
  try {
    const { default: sharp } = await import('sharp');
    return await sharp(bytes, { limitInputPixels: 64_000_000 })
      .rotate()
      .resize(PORTRAIT_EDGE, PORTRAIT_EDGE, { fit: 'cover', position: 'centre' })
      .jpeg({ quality: 92 })
      .toBuffer();
  } catch (error) {
    console.log(`🎭 Avatar portrait ${filename} could not be decoded; using the default portrait (${error.message})`);
    return null;
  }
}
