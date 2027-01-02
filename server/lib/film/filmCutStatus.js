// Match a saved Film revision to its timeline cuts for Film and Publish.
import { frameSize, hasFilmCrop, isDefaultFrame } from './filmFrame.js';
import { canonicalStringify } from '../objects.js';
import { fnv1a64 } from '../primitives/fnv1a64.js';
import { timelineCanvasDiffers, validTimelineCanvas } from '../video/videoTimelineConstraints.js';

// A teaser (chosen shots) carries no chapter either, so "no chapter" alone does not mean the whole film.
export const coversWholeFilm = source => source?.chapterId == null && !source?.shotIds;
export const isWholeFilmSource = source => source?.kind === 'film' && coversWholeFilm(source);
/** A cut that Film made. An adopted timeline belongs to a film too, and keeps its own size and rate. */
export const isFilmMadeCut = source => source?.kind === 'film' && !source.adoptedTimeline;
/** What Film does with the edits of a cut that it made, in words after another sentence. Empty for a cut that it leaves alone. */
export const updateCutNote = source => (isFilmMadeCut(source) && !source.copy && !source.shotIds
  ? ' Update cut in Film refreshes this timeline from the film and replaces them.' : '');

// Some cuts predate the finishing revision and even the canvas. A current MP4 can still reveal a mismatch.
export function filmCutFrameDiffers(cut, frame) {
  const currentRender = cut.lastRender?.olderCut ? null : cut.lastRender?.canvas;
  return timelineCanvasDiffers(validTimelineCanvas(cut.canvas) ? cut.canvas : currentRender, frameSize(frame));
}

// A page asks for every cut it lists, and a saved finishing object is replaced, never changed in place.
const fingerprints = new WeakMap();

/**
 * Identity of a version's finishing settings: settings that were changed and put back have it again, although each save has
 * a new `revision`. Only that id, the camera setups and each shot's choice of one are left out. Every other field counts,
 * also one that only a prompt uses: a field left out by mistake would call an old cut current.
 */
export function filmFinishingFingerprint(finishing) {
  const known = finishing && fingerprints.get(finishing);
  if (known) return known;
  const { revision: _revision, cameras: _cameras, shots, frame, ...film } = finishing ?? {};
  // Settings that were all taken back are saved as null and empty, which is the same film as one that never had any.
  const fingerprint = fnv1a64(canonicalStringify({
    film: Object.fromEntries(Object.entries(film).filter(([, value]) => value != null)),
    frame: isDefaultFrame(frame) ? null : frame,
    shots: Object.fromEntries(Object.entries(shots ?? {}).flatMap(([id, entry]) => {
      const { camera: _camera, ...settings } = entry ?? {};
      return Object.keys(settings).length ? [[id, settings]] : [];
    })),
  }));
  if (finishing) fingerprints.set(finishing, fingerprint);
  return fingerprint;
}

/** Whether a cut was made with these finishing settings. A cut from before fingerprints is known only by the id of the save. */
const cutHasFinishing = (cut, finishing) => cut.finishingRevision === (finishing?.revision ?? null)
  || (!!cut.finishingFingerprint && cut.finishingFingerprint === filmFinishingFingerprint(finishing));

// A copied draft can have the same saved inputs. Compare those, not the draft id.
// A script revision includes the take list, even when the selected footage is unchanged.
export function filmCutChanges(cut, revision) {
  const changes = [];
  if (cut.contentHash !== revision?.contentHash) changes.push('script or take list');
  if (cut.soundtrackRevision !== undefined && cut.soundtrackRevision !== (revision?.soundtrack?.revision ?? null)) changes.push('soundtrack');
  if (cut.finishingRevision !== undefined) {
    if (!cutHasFinishing(cut, revision?.finishing)) changes.push('finishing settings');
  } else if (hasFilmCrop(revision?.finishing)) {
    changes.push('unverified crop');
  }
  if (filmCutFrameDiffers(cut, revision?.finishing?.frame)) changes.push('frame size');
  return changes;
}

export const filmCutIsStale = (cut, revision) => filmCutChanges(cut, revision).length > 0;

// An owned output takes precedence over legacy cuts. Explicit editing copies never displace it.
export function currentFilmCut(cuts, revision) {
  const primary = cuts.find(cut => cut.managed);
  const matches = cut => !cut.independent && !filmCutIsStale(cut, revision);
  return primary ? (matches(primary) ? primary : null) : cuts.find(matches);
}
