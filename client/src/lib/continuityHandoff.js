/** Preserve a source shot identity when handing its prompt to Media Gen. */

const kinds = ['creative-director', 'music-video'];

export function continuityFields(params) {
  const kind = params.get('continuityKind');
  const id = params.get('continuityProject');
  const shotId = params.get('continuityShot');
  return kinds.includes(kind) && id && shotId ? { continuityShot: { kind, id, shotId } } : {};
}

export function continuityHandoffUrl(mediaKind, shot) {
  const query = new URLSearchParams({
    continuityKind: shot.kind,
    continuityProject: shot.id,
    continuityShot: shot.shotId,
  });
  return `/media/${mediaKind}?${query}`;
}
