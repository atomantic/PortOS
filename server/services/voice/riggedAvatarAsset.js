/** Verify an existing local GLB before assigning a rig to a voice channel. */
import { open, constants } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { normalizePortraitLook } from '../../lib/humanoidAvatars/portraitLook.js';
import { humanoidModelRevision, inspectVoiceRigGlb, isHumanoidVoiceReady, isRigCamera, isRigMediaKey, MAX_VOICE_RIG_BYTES } from '../../lib/voice/riggedAvatar.js';

export async function requireVoiceRigAsset(mediaKey, { directory = PATHS.models } = {}) {
  if (!isRigMediaKey(mediaKey)) throw new ServerError('Choose a local GLB model from Catalog.', { status: 422, code: 'VOICE_RIG' });
  return inspectLocalRig(join(directory, mediaKey));
}

async function resolveHumanoidRig(id) {
  const { getHumanoidAvatar, getHumanoidAvatarGlbPath } = await import('../humanoidAvatars/humanoidAvatarService.js');
  const path = await getHumanoidAvatarGlbPath(id);
  const record = await getHumanoidAvatar(id).catch(error => {
    // Legacy local GLB-only rigs still undergo the byte checks on assignment.
    if (error.code === 'AVATAR_NOT_FOUND') return null;
    throw error;
  });
  if (record && !isHumanoidVoiceReady(record.build)) {
    throw new ServerError('This avatar lacks the mouth controls required for Voice Call.', { status: 422, code: 'VOICE_RIG' });
  }
  return { path, record };
}

export async function requireHumanoidVoiceRigAsset(id) {
  const { path, record } = await resolveHumanoidRig(id);
  const rig = await inspectLocalRig(path);
  if (!record) return rig;
  return { ...rig, portraitCamera: record.build.portraitCamera, revision: humanoidModelRevision(record) };
}

/** Refresh just the metadata of a bound avatar. Never read a multi-MiB GLB on a library refresh. */
export async function describeHumanoidVoiceRig(id) {
  try {
    const { record } = await resolveHumanoidRig(id);
    if (!record) return {};
    const { build, spec } = record;
    return {
      humanoidName: spec.name,
      revision: humanoidModelRevision(record),
      backend: build.backend,
      ...(build.backend === 'metahuman' && spec.portraitLook && { portraitLook: normalizePortraitLook(spec.portraitLook) }),
      ...(isRigCamera(build.portraitCamera) && { portraitCamera: build.portraitCamera }),
    };
  } catch {
    // Isolate a deleted or unreadable rig from the other channels and their audio.
    return { unavailable: true };
  }
}

async function inspectLocalRig(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_VOICE_RIG_BYTES) throw new Error('Rig file is missing or exceeds 128 MiB.');
    return inspectVoiceRigGlb(await file.readFile());
  } catch (error) {
    throw new ServerError(error.code ? 'Rig asset is not available on this instance.' : error.message, { status: 422, code: 'VOICE_RIG' });
  } finally {
    await file?.close();
  }
}
