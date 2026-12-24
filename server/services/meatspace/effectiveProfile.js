import { join } from 'node:path';
import { PATHS, readJSONFile } from '../../lib/fileUtils.js';
import { mlGetProfileIfEnabled } from '../mortalLoomStore.js';

/**
 * MortalLoom iCloud: `store.profile` is authoritative over the local MeatSpace
 * config while sync is enabled, so edits made in the iOS/macOS app take effect
 * without a manual import. An absent key keeps the local value; an explicit
 * `null` is a clear. `profile` is null when sync is off or the store is
 * unreadable.
 */
export function overlayMortalLoomProfile(config, profile) {
  if (!profile) return config;
  const effective = { ...config };
  if ('biologicalSex' in profile) {
    effective.sex = profile.biologicalSex ?? null;
    effective.sexSource = 'mortalloom';
  }
  if ('birthDate' in profile) effective.birthDate = profile.birthDate ?? null;
  if (profile.lifestyle && typeof profile.lifestyle === 'object') {
    effective.lifestyle = { ...config?.lifestyle, ...profile.lifestyle };
  }
  return effective;
}

/**
 * The effective birth date over a local fallback: the caller's own, else the one
 * set in MeatSpace, which older installs kept only there. `synced` means the MortalLoom
 * profile supplied it (an empty value is a clear). `readable: false` means sync
 * is on, the store is unreadable and there is no local date, so "unset" cannot
 * be trusted; with a local date, that date serves.
 */
export async function readEffectiveBirthDate(ownBirthDate) {
  const localBirthDate = ownBirthDate || ((await readJSONFile(join(PATHS.meatspace, 'config.json'), null))?.birthDate ?? ownBirthDate);
  // `undefined` = sync is on but the store is unreadable.
  const profile = await mlGetProfileIfEnabled({ strict: true }).catch(() => undefined);
  if (profile === undefined && !localBirthDate) return { birthDate: null, readable: false, synced: false };
  const { birthDate } = overlayMortalLoomProfile({ birthDate: localBirthDate }, profile);
  return { birthDate, readable: true, synced: Boolean(profile) && 'birthDate' in profile };
}
