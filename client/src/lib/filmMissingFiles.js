/**
 * What the Film page knows of files that are not on this machine: the work's `missingFiles`, `[{ kind, filename, elsewhere? }]`.
 * It covers what the film plays, as the last read of the work found it. Undefined means that nothing is known.
 */

/**
 * `missing`, `elsewhere` (only another machine of the owner has the file, so the page can play it and a render here cannot),
 * or null for a take whose file is here, is not known, or was picked from this computer for a try.
 */
export function takeFileState(missingFiles, take) {
  if (!take || take.file) return null;
  const gone = missingFiles?.find(({ kind, filename }) => kind !== 'music' && filename === take.filename);
  return gone ? (gone.elsewhere ? 'elsewhere' : 'missing') : null;
}

/** The soundtrack tracks whose file is missing. */
export const tracksWithoutFile = (missingFiles, tracks) => {
  const gone = new Set((missingFiles ?? []).filter(({ kind }) => kind === 'music').map(({ filename }) => filename));
  return (tracks ?? []).filter((track) => gone.has(track.filename));
};
