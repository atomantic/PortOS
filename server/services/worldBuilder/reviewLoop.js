/**
 * The review → improve loop for a World Builder concept (#25618).
 *
 * The reviewer sees the concept's view images and their candidate surface
 * maps (attached as images, each named in the prompt) and returns structured
 * findings. The editor reads those findings and answers with actions PortOS
 * can carry out: queuing new candidate maps for a view on the catalog item.
 * Prompts are built here and nowhere else, so the compose preview and the run
 * send the same text.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { resolveImageInputPath } from '../../lib/pathSafety.js';
import {
  LOCAL_SURFACE_MAP_MODE, REFERENCE_SLOTS, REFERENCE_SLOT_LABELS, SURFACE_MAP_LABELS, SURFACE_MAP_TYPES, mapCandidates, normalizeDimensions, viewImages, isGeometryMapCandidate, surfaceMapAdvisory, surfaceMapRegistrationLabel,
} from '../../lib/catalog/catalogSurfaceMaps.js';
import { getCatalogType } from '../../lib/catalog/catalogTypes.js';
import { findingsBrief } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { listMediaForIngredient } from '../catalogDB/media.js';

const TYPE_NOUN = { character: 'cast member', object: 'object', place: 'environment' };
// Images attached per review: every view plus its newest candidates of each type.
const MAPS_PER_TYPE = 2;

/**
 * The concept's catalog item, its view images and the images an agent is shown,
 * in order. `mapsPerType` caps candidates per view and map type (newest first);
 * `skipFailed` leaves out maps that failed their format check. An item without
 * views is refused, unless the work has its model to go by (`needsViews: false`).
 */
export async function conceptContext(catalogId, { mapsPerType = MAPS_PER_TYPE, skipFailed = false, needsViews = true } = {}) {
  const item = await getIngredient(catalogId);
  if (!item) throw new ServerError('That catalog item no longer exists.', { status: 400, code: 'WORLD_CONCEPT_MISSING' });
  const media = await listMediaForIngredient(item.id);
  const views = viewImages(media);
  const images = [];
  for (const slot of REFERENCE_SLOTS) {
    const view = views[slot];
    if (!view) continue;
    images.push({ label: REFERENCE_SLOT_LABELS[slot], mediaKey: view.mediaKey });
    for (const type of SURFACE_MAP_TYPES) {
      const candidates = mapCandidates(media, view.mediaKey, type).filter((m) => !skipFailed || isGeometryMapCandidate(m));
      for (const [index, m] of candidates.slice(0, mapsPerType).entries()) {
        const check = m.library?.map?.check;
        const advisory = surfaceMapAdvisory(m.library?.map?.source);
        const source = m.library?.map?.source?.model || m.library?.map?.source?.mode || 'unknown model';
        images.push({
          label: `${REFERENCE_SLOT_LABELS[slot]} ${SURFACE_MAP_LABELS[type].toLowerCase()} candidate ${index + 1} (${source}; format check ${check ? (check.ok ? 'passed' : 'failed') : 'not run'}; registration ${surfaceMapRegistrationLabel(m)})${advisory ? `. ${advisory}` : ''}`,
          mediaKey: m.mediaKey, slot, type,
        });
      }
    }
  }
  const attached = images.map((image) => ({ ...image, path: resolveImageInputPath(image.mediaKey) })).filter((image) => image.path);
  if (needsViews && !attached.length) {
    throw new ServerError('This item has no view images yet. Add its views in Assets first.', { status: 400, code: 'WORLD_CONCEPT_EMPTY' });
  }
  return { item, views, images: attached };
}

// A reference sheet is several views in panels on one image; say so, so it is not read as one view.
export const sheetLines = ({ views }) => (views?.sheet
  ? ['The reference sheet shows the subject from several angles in separate panels of one image, and each of its maps covers every panel.'] : []);

/** How an item looks, in the words of its catalog record. */
export const itemDescription = (item) => String(item.payload?.[getCatalogType(item.type)?.primaryContentKey] || '').trim();

/** The world an item belongs to: its name, description and the saved copy of its universe's and mood board's style. */
export function worldLines({ name, description, style }) {
  const { universe, moodBoard } = style?.styleSnapshot || {};
  const sources = [['Universe', universe], ['Mood board', moodBoard]].filter(([, source]) => source?.text);
  return [
    `World: ${name}${description ? `. ${description}` : ''}`,
    ...(sources.length ? ['Style to match:', ...sources.map(([label, source]) => `${label} "${source.name}": ${source.text}`)] : []),
  ];
}

export function subjectLines({ item }) {
  const dims = normalizeDimensions(item.payload?.dimensions);
  const size = dims ? Object.entries(dims).map(([k, v]) => `${k.replace(/M$/, '')} ${v} m`).join(', ') : (item.payload?.size || 'not given');
  const looks = itemDescription(item);
  return [
    `Subject: ${item.name} (${TYPE_NOUN[item.type] || item.type}).`,
    ...(looks ? [`How it looks: ${looks}`] : []),
    `Real-world size: ${size}.`,
  ];
}

const imageList = (images) => images.map((image, i) => `Image ${i + 1}: ${image.label}`).join('\n');

/** The reviewer prompt for a concept's 3D references. */
export function buildConceptReviewPrompt(context) {
  return [
    'You are reviewing the 3D references for one subject that will be modeled in Blender.',
    ...subjectLines(context),
    ...sheetLines(context),
    'The attached images, in order:',
    imageList(context.images),
    '',
    'Check that the views show the same subject at the same scale and pose, that a character is in its natural pose, and that each depth map, normal map and mask matches its view: same outline and framing, depth shading by distance only (near light, far dark), normals in the standard light-blue encoding, masks pure black and white. Name a missing view or map as a finding too.',
    'Answer with JSON only: {"verdict":"pass"|"needs-work","findings":[{"severity":"blocker"|"major"|"minor","target":"<which view or map>","summary":"<what is wrong>","suggestedFix":"<what to do>"}]}. Use an empty findings list when everything is usable.',
  ].join('\n');
}

/** The editor prompt: the reviewer's findings and the actions PortOS can take. */
export function buildConceptImprovePrompt(context, findings) {
  const filled = REFERENCE_SLOTS.filter((slot) => context.views[slot]);
  return [
    'You are improving the 3D references for one subject that will be modeled in Blender.',
    ...subjectLines(context),
    `Views with an image: ${filled.join(', ') || 'none'}.`,
    'A reviewer found:',
    findingsBrief(findings) || '(no findings)',
    '',
    'You can fix a finding about a depth map, normal map or mask by making a new candidate for that view; the old ones are kept. Only views with an image can get maps. The "sheet" slot is the reference sheet, which shows several views in panels of one image; it can get maps but is never made here.',
    'You can fix a missing or poor view by making a new view image: the side and back views are made to match the front view, and the front view from the cover image. A new image fills an empty view slot; otherwise it waits for the person to choose it. Maps for a new view are made after it exists, in a later run.',
    'Choose the fewest actions that address the findings.',
    'Answer with JSON only: {"actions":[{"action":"make-map","slot":"front"|"side"|"back"|"sheet","type":"depth"|"normals"|"mask","reason":"<the finding it fixes>"} or {"action":"make-view","slot":"front"|"side"|"back","reason":"<the finding it fixes>"}]}. Use an empty list when nothing would help.',
  ].join('\n');
}

/**
 * Carry out the editor's actions: queue a new candidate map or view image per
 * action with the project's map source. The local depth model makes depth only, so with it a
 * normals or mask action is reported as skipped.
 */
export async function applyConceptActions({ catalogId, views, mapSource, actions }) {
  const { generateCatalogSurfaceMap, generateCatalogView } = await import('../catalog/catalogSurfaceMaps.js');
  const outcomes = [];
  for (const action of actions) {
    if (action.action === 'make-view') {
      // The local depth model draws no images: views then use the catalog's default image model.
      const mode = mapSource === LOCAL_SURFACE_MAP_MODE ? undefined : mapSource;
      const queued = await generateCatalogView(catalogId, { slot: action.slot, mode })
        .then(() => ({ outcome: 'queued' }), (error) => ({ outcome: 'failed', note: error.message }));
      outcomes.push({ ...action, ...queued });
      continue;
    }
    const view = views[action.slot];
    if (!view) {
      outcomes.push({ ...action, outcome: 'skipped', note: `There is no ${action.slot} view.` });
      continue;
    }
    if (mapSource === LOCAL_SURFACE_MAP_MODE && action.type !== 'depth') {
      outcomes.push({ ...action, outcome: 'skipped', note: 'The local depth model makes depth maps only. Choose an image model as the map source.' });
      continue;
    }
    const queued = await generateCatalogSurfaceMap(catalogId, { mediaKey: view.mediaKey, kind: view.kind, type: action.type, mode: mapSource })
      .then(() => ({ outcome: 'queued' }), (error) => ({ outcome: 'failed', note: error.message }));
    outcomes.push({ ...action, ...queued });
  }
  return outcomes;
}
