/** Load the saved 3D model choices while a Voice Call channel picker is open. */
import { isHumanoidAvatarId } from '../../../server/lib/humanoidAvatars/humanoidAvatarSpec.js';
import { listHumanoidAvatars } from '../services/apiHumanoidAvatars';
import { useSocketResource } from './useSocketResource';

const AVATAR_EVENTS = ['voice:avatar:library:changed'];

async function loadHumanoids({ signal }) {
  const result = await listHumanoidAvatars({}, { signal, silent: true });
  if (!Array.isArray(result?.avatars) || result.avatars.some(item => !isHumanoidAvatarId(item?.id)
    || typeof item.spec?.name !== 'string' || !item.spec.name.trim()
    || typeof item.build?.backend !== 'string' || !item.build.backend.trim())) {
    throw new Error('Invalid humanoid list');
  }
  return result.avatars;
}

export default function useVoiceHumanoids(enabled) {
  return useSocketResource(loadHumanoids, { events: AVATAR_EVENTS, enabled });
}
