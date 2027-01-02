export const artworkSrc = (kind, filename) => (kind === 'thumbnail' ? `/data/video-thumbnails/${encodeURIComponent(filename)}` : `/data/images/${encodeURIComponent(filename)}`);

const kitOf = (project) => project?.publishKit || {};
const coverImage = (kit, label) => (kit.coverArt?.source?.kind === 'image' ? [['Cover images', 'image', kit.coverArt.source.filename, label]] : []);
const videoFrames = (filenames, label) => filenames.map((f, i) => ['Video frames', 'thumbnail', f, label(i)]);

// Each group lists `[heading, kind, filename, label]` rows. A list puts a picture under the first group that names it.
const GROUPS = {
  takenFrames: (project) => videoFrames(kitOf(project).frames || [], (i) => `Taken frame ${i + 1}`),
  bestFrame: (project) => videoFrames((kitOf(project).thumbnails || []).slice(0, 1), () => 'Video frame 1 (best)'),
  videoFrames: (project) => videoFrames(kitOf(project).thumbnails || [], (i) => `Video frame ${i + 1}`),
  // An image picked from history or uploaded is in none of the other groups.
  currentCover: (project) => coverImage(kitOf(project), 'Current cover image'),
  coverImages: (project) => [
    ...coverImage(kitOf(project), 'Cover image'),
    ...(kitOf(project).coverArt?.generated || []).map((f) => ['Cover images', 'image', f, 'Cover image']),
  ],
  thumbnailImages: (project) => {
    const thumb = kitOf(project).youtubeThumbnail;
    return [
      ...(thumb?.generated || []).map((f, i) => ['Thumbnail images', 'image', f, `Painted ${i + 1}`]),
      ...(thumb?.source?.kind === 'image' ? [['Thumbnail images', 'image', thumb.source.filename, 'Current thumbnail image']] : []),
    ];
  },
  castAndSets: (project) => Object.entries(project?.castAndSets?.images || {}).map(([key, img]) => ['Cast & Sets', 'image', img?.imageId, `Cast & Sets: ${key}`]),
  lookReferences: (project) => (project?.visualSpec?.references || []).map((ref) => ['Look references', 'image', ref?.imageId, ref?.label || 'Look reference']),
  shotStills: (project) => (project?.scenes || []).map((scene, i) => ['Shot stills', 'image', scene?.referenceImageId, `Shot ${i + 1}${scene?.sectionLabel ? ` (${scene.sectionLabel})` : ''}`]),
};

/** The pictures of the named groups, in that order, each listed once. */
export function artworkSources(project, order) {
  const seen = new Set();
  const out = [];
  for (const [group, kind, filename, label] of order.flatMap((name) => GROUPS[name](project))) {
    if (!filename || seen.has(`${kind}:${filename}`)) continue;
    seen.add(`${kind}:${filename}`);
    out.push({ group, kind, filename, label, src: artworkSrc(kind, filename) });
  }
  return out;
}

/**
 * Image picks grouped under their headings, in the order each heading first
 * appears, so a long board's stills stay findable under "Shot stills" and
 * "Cast & Sets" rather than in one unlabeled run.
 */
export function groupSources(sources) {
  const groups = new Map();
  for (const source of sources) {
    if (!groups.has(source.group)) groups.set(source.group, []);
    groups.get(source.group).push(source);
  }
  return [...groups].map(([heading, items]) => ({ heading, items }));
}
