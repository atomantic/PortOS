/**
 * Conservative image-frame contour comparison on a shared normalized grid.
 *
 * This is not camera calibration or metric geometry: even an aligned outline
 * says nothing about interior depth. Never crop or recenter the subject.
 */
const ALPHA_LOW = 16;
const ALPHA_HIGH = 239;
const BORDER_TOLERANCE = 12;
const FOREGROUND_TOLERANCE = 32;
const MIN_COVERAGE = 0.02;

function contour(data, width, height, method, classify) {
  const mask = new Uint8Array(width * height);
  let count = 0;
  let ambiguous = 0;
  for (let i = 0; i < mask.length; i++) {
    const result = classify(i * 4);
    if (result === null) ambiguous++;
    else if (result) { mask[i] = 1; count++; }
  }
  if (count < mask.length * MIN_COVERAGE || count > mask.length * (1 - MIN_COVERAGE)
    || ambiguous > mask.length * 0.04) return null;
  return { mask, count, method };
}

function alphaContour(data, width, height) {
  return contour(data, width, height, 'alpha', i => data[i + 3] <= ALPHA_LOW ? false : data[i + 3] >= ALPHA_HIGH ? true : null);
}

function borderContour(data, width, height) {
  // Do not infer the silhouette of a scene with a textured or multicolored
  // frame. Require nearly uniform opaque border samples and a clear color gap.
  const bg = [data[0], data[1], data[2]];
  const distance = i => Math.max(...bg.map((value, c) => Math.abs(value - data[i + c])));
  let border = 0;
  let matches = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x !== 0 && y !== 0 && x !== width - 1 && y !== height - 1) continue;
      const i = (y * width + x) * 4;
      border++;
      if (data[i + 3] >= ALPHA_HIGH && distance(i) <= BORDER_TOLERANCE) matches++;
    }
  }
  // A cropped subject can meet the border; a candidate can still supply
  // evidence through its remaining background, but source foreground must
  // be well separated from the edge (see assessFrameRegistration).
  if (matches / border < 0.75) return null;
  const result = contour(data, width, height, 'uniform-border', i =>
    distance(i) <= BORDER_TOLERANCE ? false : distance(i) >= FOREGROUND_TOLERANCE ? true : null);
  return result && { ...result, borderAgreement: matches / border };
}

function maskContour(data, width, height) {
  // An explicitly binary mask has white subject on black background.
  return contour(data, width, height, 'binary-mask', i =>
    Math.min(data[i], data[i + 1], data[i + 2]) >= ALPHA_HIGH ? true
      : Math.max(data[i], data[i + 1], data[i + 2]) <= ALPHA_LOW ? false : null);
}

function extents(mask, width, height) {
  let left = width, right = -1, top = height, bottom = -1;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const x = i % width, y = Math.floor(i / width);
    left = Math.min(left, x); right = Math.max(right, x);
    top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  return [left / width, (right + 1) / width, top / height, (bottom + 1) / height];
}

const UNRELIABLE_SOURCE = 'The source has no reliable isolated foreground contour.';

// The only foreground trusted as ground truth: useful alpha, or a subject clear
// of a nearly uniform border. Null for anything else.
function sourceContour(source, width, height) {
  const reference = alphaContour(source, width, height) || borderContour(source, width, height);
  return !reference || (reference.method === 'uniform-border' && reference.borderAgreement < 0.98) ? null : reference;
}

/**
 * A white-on-black mask plane of the contour the alignment check trusts, from
 * RGBA source pixels, or the reason there is none. Ambiguous edge pixels stay
 * background: only certain foreground is claimed.
 */
export function sourceOutlineMask(source, width, height) {
  const reference = sourceContour(source, width, height);
  if (!reference) return { mask: null, reason: `${UNRELIABLE_SOURCE} A local mask needs a transparent background, or a plain one with the whole subject clear of the edges.` };
  return { mask: reference.mask.map(value => value * 255), method: reference.method };
}

const uncertain = reason => ({ status: 'uncertain', method: 'normalized-frame-v1', reasons: [reason] });

export function assessFrameRegistration({ type, source, candidate, width, height }) {
  const reference = sourceContour(source, width, height);
  if (!reference) return uncertain(`${UNRELIABLE_SOURCE} Compare this map with the source visually.`);
  // Depth intensity encodes distance, not a silhouette. The only reliable
  // contour on depth is genuine transparent background.
  const mapped = type === 'mask' ? maskContour(candidate, width, height)
    : alphaContour(candidate, width, height) || (type === 'normals' ? borderContour(candidate, width, height) : null);
  if (!mapped) return uncertain('The map has no reliably measurable foreground contour. Its format is not evidence of alignment.');
  const referenceBox = extents(reference.mask, width, height);
  const mappedBox = extents(mapped.mask, width, height);
  let both = 0;
  for (let i = 0; i < reference.mask.length; i++) if (reference.mask[i] && mapped.mask[i]) both++;
  const overlap = both / (reference.count + mapped.count - both);
  const delta = Math.max(...referenceBox.map((v, i) => Math.abs(v - mappedBox[i])));
  const extra = (mapped.count - both) / mapped.count;
  const missing = (reference.count - both) / reference.count;
  const method = `normalized-frame-v1:${reference.method}:${mapped.method}`;
  // Where each outline sits in its own full frame, as [left, right, top, bottom] fractions.
  const round = value => Math.round(value * 1000) / 1000;
  const evidence = { overlap: round(overlap), source: referenceBox.map(round), map: mappedBox.map(round) };
  if (overlap >= 0.88 && delta <= 0.035) {
    return { status: 'aligned', method, evidence, reasons: ['The measurable foreground contours agree in the original image frame. Interior geometry is not verified.'] };
  }
  // Flat normals can equal the background encoding, so missing normal pixels
  // alone are not evidence of a crop. A displaced contour outside the source
  // is stronger evidence; binary/alpha maps explicitly declare foreground.
  const explicit = mapped.method !== 'uniform-border';
  // A uniform border is not an explicit segmentation. Foreground matching
  // the background color can disappear (e.g. pale clothing on a white
  // studio backdrop). A larger declared mask that contains the inferred
  // source may be perfectly aligned, so demand two-sided displacement
  // evidence for an inferred source. Explicit source alpha retains the
  // stronger one-sided extent test.
  const sourceEvidence = reference.method === 'alpha' || (missing >= 0.15 && extra >= 0.22);
  if (overlap < 0.72 && delta >= 0.08 && sourceEvidence && (explicit || extra >= 0.22)) {
    return { status: 'mismatch', method, evidence, reasons: [`Foreground outline disagrees with the source frame (overlap ${Math.round(overlap * 100)}%, largest edge displacement ${Math.round(delta * 100)}%). The subject may be cropped, zoomed or shifted.`] };
  }
  if (!sourceEvidence && reference.method === 'uniform-border') {
    return { status: 'uncertain', method, evidence, reasons: ['The inferred source contour may omit foreground that matches its background. One-sided outline differences do not establish a crop or shift. Compare visually.'] };
  }
  return { status: 'uncertain', method, evidence, reasons: ['The measurable contours differ; there is not enough evidence to establish alignment or a crop. Compare visually.'] };
}
