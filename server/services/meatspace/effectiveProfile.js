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
