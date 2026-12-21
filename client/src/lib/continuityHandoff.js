/** Preserve a source shot identity when handing its prompt to Media Gen. */

import { FILM_FILING_PARAMS } from './filmFiling.js';

const kinds = ['creative-director', 'music-video'];

/** The explicit `continuityShot` request field a Creative Director or Music Video handoff sends. */
export function continuityFields(params) {
  const kind = params.get('continuityKind');
  const id = params.get('continuityProject');
  const shotId = params.get('continuityShot');
  return kinds.includes(kind) && id && shotId ? { continuityShot: { kind, id, shotId } } : {};
}

/**
 * The shot whose continuity ledger a Media Gen page shows. A Film handoff names its work, draft
 * version and shot through its filing params; the request's `filmShot` tag carries that identity,
 * so it needs no separate `continuityShot` field.
 */
export function continuityShotOf(params) {
  const explicit = continuityFields(params).continuityShot;
  if (explicit) return explicit;
  const id = params.get(FILM_FILING_PARAMS.workId);
  const draftId = params.get(FILM_FILING_PARAMS.draftId);
  const shotId = params.get(FILM_FILING_PARAMS.shotId);
  return id && draftId && shotId ? { kind: 'film', id, draftId, shotId } : null;
}

export function continuityHandoffUrl(mediaKind, shot) {
  const query = new URLSearchParams({
    continuityKind: shot.kind,
    continuityProject: shot.id,
    continuityShot: shot.shotId,
  });
  return `/media/${mediaKind}?${query}`;
}
