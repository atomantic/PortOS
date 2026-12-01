/** Build the served URL for a Code Animation soundtrack source. */
export function codeAnimationAudioUrl(source, filename) {
  if (!filename) return null;
  const prefix = source === 'upload' ? '/api/uploads' : '/data/music';
  return `${prefix}/${encodeURIComponent(filename)}`;
}
