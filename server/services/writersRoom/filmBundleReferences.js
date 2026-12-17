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

/** Only already-validated TAKE directives are rewritten; ordinary prose stays intact. */
export function remapFilmTakeReferences(body, assets) {
  return body.split('\n').map(line => {
    const refs = filmTakeReferences(line);
    if (!refs.length) return line;
    const { area, filename } = refs[0];
    const replacement = assets.get(`${area}\u0000${filename}`)?.filename;
    if (!replacement) throw new Error('Film take mapping is missing');
    return line.replace(/^(\s*\[\[TAKE\s+)([^\s\]|]+)/i, (_match, prefix) => `${prefix}${replacement}`);
  }).join('\n');
}
