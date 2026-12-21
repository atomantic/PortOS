/**
 * Settings diff for the Media History compare dialog: turns two full media records into comparable rows and decides when a pair is comparable.
 */
import { extractVideoSourceImages } from '../components/media/lightboxMeta.js';

const present = (value) => (value === undefined || value === null || value === '' ? null : value);
const NO_PROMPT = '(no prompt)';

function sourceShot(raw = {}) {
  return present(raw.sourceShotId ?? raw.sourceSceneId ?? raw.filmShotId);
}

function referenceImages(item) {
  if (item.kind === 'video') return extractVideoSourceImages(item).map((entry) => entry.filename);
  const raw = item.raw || {};
  const names = [raw.referenceImageNames, raw.referenceImages, raw.sourceImageFile ? [raw.sourceImageFile] : null]
    .find(Array.isArray);
  return (names || []).map((entry) => (typeof entry === 'string' ? entry : entry?.filename)).filter(Boolean);
}

const ROWS = [
  { label: 'Prompt', text: true, read: (item) => (item.prompt === NO_PROMPT ? null : present(item.prompt)) },
  { label: 'Negative prompt', text: true, read: (item) => present(item.negativePrompt) },
  { label: 'Model', read: (item) => present(item.modelId) },
  { label: 'Seed', read: (item) => present(item.seed ?? item.raw?.seed) },
  { label: 'Steps', read: (item) => present(item.steps ?? item.raw?.steps) },
  { label: 'Guidance', read: (item) => present(item.guidance ?? item.raw?.guidanceScale ?? item.raw?.guidance_scale) },
  { label: 'Size', read: (item) => (item.width && item.height ? `${item.width}×${item.height}` : null) },
  { label: 'Reference images', read: (item) => referenceImages(item).join(', ') || null },
  { label: 'Source shot', read: (item) => sourceShot(item.raw) },
];

/**
 * The settings of two full media records (not compact rows) as comparable rows. A row with no value on
 * either side is omitted; `differs` marks the rows the Compare dialog shows by default.
 */
export function buildSettingsDiff(a, b) {
  return ROWS.map(({ label, text = false, read }) => {
    const left = read(a);
    const right = read(b);
    if (left === null && right === null) return null;
    return { label, text, left: left === null ? '—' : String(left), right: right === null ? '—' : String(right), differs: String(left) !== String(right) };
  }).filter(Boolean);
}

/** Compare is offered for exactly two items of one kind. */
export function comparablePair(items) {
  return items.length === 2 && items[0].kind === items[1].kind ? items : null;
}
