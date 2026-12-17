/** References used by both Film export and import validation. */
export const filmBundleMediaAreas = Object.freeze({ portrait: 'images', reference: 'images', video: 'videos', audio: 'audio', model: 'models' });

export function filmTakeReferences(body) {
  const refs = [];
  for (const line of body.split('\n')) {
    const match = line.trim().match(/^\[\[TAKE\s+([\w-][\w.-]*\.(png|webp|jpe?g|mp4|mov|m4v|webm))(?:\s*\|\s*(.+?))?\]\]$/i);
    if (match) refs.push({ area: /^(mp4|mov|m4v|webm)$/i.test(match[2]) ? 'videos' : 'images', filename: match[1] });
  }
  return refs;
}
