/** Verify an existing local GLB before assigning a rig to a voice channel. */
import { open, constants } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { inspectVoiceRigGlb, isRigMediaKey, MAX_VOICE_RIG_BYTES } from '../../lib/voice/riggedAvatar.js';

export async function requireVoiceRigAsset(mediaKey, { directory = PATHS.models } = {}) {
  if (!isRigMediaKey(mediaKey)) throw new ServerError('Choose a local GLB model from Catalog.', { status: 422, code: 'VOICE_RIG' });
  return inspectLocalRig(join(directory, mediaKey));
}

export async function requireHumanoidVoiceRigAsset(id) {
  const { getHumanoidAvatarGlbPath } = await import('../humanoidAvatars/humanoidAvatarService.js');
  return inspectLocalRig(await getHumanoidAvatarGlbPath(id));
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
