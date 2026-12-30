/** Shared limits and render dependencies for a visual commission's optional cast, sets and props. */

import { LOOM_LIMITS } from '../fableLoom/fableLoomLimits.js';

// Queueable providers with a selectable catalog of renderer models.
export const COMMISSION_IMAGE_MODEL_MODES = ['local', 'fal', 'runway', 'google', 'higgsfield'];
export const COMMISSION_VIDEO_MODEL_MODES = [...COMMISSION_IMAGE_MODEL_MODES, 'vivix'];
export const PRODUCTION_TYPES = ['character', 'place', 'object'];
export const PRODUCTION_SUBJECT_MAX = 12;
export const PRODUCTION_DIRECTION_MAX = 500;
export const OPENING_FRAME = 'opening-frame';

export function productionIssue(production, { targetAbility, sketchSet, universeId, generation }) {
  if (!production) return null;
  if (sketchSet || !['image', 'video'].includes(targetAbility)) return 'Catalog production requires an image or video commission.';
  const destination = destinationFor(production.destination);
  if (production.destination && destination?.ability !== targetAbility) return 'Choose a project that matches this kind of render.';
  if (destination?.single && generation?.imageCount > 1) return 'This project takes one image.';
  if (production.destination === 'image-to-3d' && !production.model3dTarget) return 'Choose a 3D generator.';
  if (production.trackId && production.destination !== 'music-video-project') return 'Choose a Music Video project to use a saved track.';
  if (production.model3dTarget && production.destination !== 'image-to-3d') return 'Choose a 3D model as the output first.';
  if (production.fileInUniverse && !(typeof universeId === 'string' && universeId.trim())) return 'Choose the universe that will receive the work.';
  if (production.openingFrame && targetAbility !== 'video') return 'Only a video can start from an opening frame.';
  if (targetAbility === 'video' && !production.openingFrame && production.subjects.some(s => s.sheet)) {
    return 'Use an opening frame to bring the reference sheets into the video.';
  }
  const ids = new Set();
  let total = 0;
  for (const subject of production.subjects) {
    if (subject.source === 'existing') {
      if (ids.has(subject.ingredientId)) return 'Choose each catalog entry only once.';
      ids.add(subject.ingredientId);
      total++;
    } else {
      const count = Number(subject.count);
      if (!Number.isInteger(count) || count < 1) return 'Enter a positive whole number for every new subject.';
      total += count;
    }
  }
  if (total > PRODUCTION_SUBJECT_MAX) return `Choose up to ${PRODUCTION_SUBJECT_MAX} cast members, environments and objects in total.`;
  return null;
}

// The server expands counts before planning. Step ids refer to those stable slots, including on re-plan.
export const sheetStepId = index => `sheet-${index + 1}`;

// The image renderer picked for a step. Null follows the install's image defaults.
export function imageStepPin(project, stepId) {
  const production = project.commissionProduction;
  const subject = production?.subjects.find((s, index) => s.sheet && stepId === sheetStepId(index));
  if (!production || (!subject && stepId !== OPENING_FRAME)) return project.renderBackend?.image ?? null;
  const pin = subject?.type === 'character' && production.castSheets ? production.castSheets : production.references;
  return pin && pin.mode !== 'auto' ? pin : null;
}

export function productionReferenceIds(production) {
  if (!production) return [];
  const ids = production.subjects.flatMap((subject, index) => subject.sheet ? [sheetStepId(index)] : []);
  if (production.openingFrame) ids.push(OPENING_FRAME);
  return ids;
}

// A project starts with one or more real renders. Every choice has a specific
// native writer and route. No paths or action names come from model output.
// `draftMax` is the size of the project field that stores the draft. A manuscript has none.
export const COMMISSION_DESTINATIONS = Object.freeze({
  film: { label: 'Film project', ability: 'video', path: '/film/', draft: 'Write the opening shot as present-tense screenplay action. Omit headings and production markup.', outcome: 'A screenplay with the clip as its first take.' },
  'music-video-project': { label: 'Music Video project', ability: 'video', path: '/music-video/', draftMax: 8000, draft: 'Write a music video treatment connecting the visual motif, action and rhythm.', outcome: 'A treatment, cast and rendered media pool. Pick a saved track here or add the song in Music Video.' },
  storyboard: { label: 'Storyboard', ability: 'image', path: '/storyboards/', outcome: 'Each finished image becomes a panel in order.' },
  'image-to-3d': { label: '3D model', ability: 'image', path: '/3d/', single: true, outcome: 'Render one isolated subject, then start local 3D generation from that image.' },
  'blender-model': { label: 'Blender model project', ability: 'image', path: '/3d/blender/', outcome: 'A Blender modeling brief with the generated images as references.' },
  'mood-board': { label: 'Mood board', ability: 'image', path: '/mood-boards/', outcome: 'A new board of rendered visual studies, separate from the source board.' },
  story: { label: 'Short story', ability: 'image', path: '/writers-room/works/', single: true, draft: 'Write the complete short story. Render its cover.', outcome: 'A first draft in Writers Room and a cover image.' },
  loom: { label: 'FableLoom project', ability: 'image', path: '/fableloom/', single: true, draftMax: LOOM_LIMITS.PREMISE_MAX, draft: 'Write an interactive story premise, including the first consequential choice and its branches.', outcome: 'An interactive story premise and a visual study.' },
  tarot: { label: 'Tarot deck', ability: 'image', path: '/decks/', outcome: 'A new tarot deck with art for the first cards.' },
  playing: { label: 'Playing cards', ability: 'image', path: '/decks/', outcome: 'A new playing deck with art for the first cards.' },
});

export function destinationFor(id) {
  return Object.hasOwn(COMMISSION_DESTINATIONS, id) ? COMMISSION_DESTINATIONS[id] : null;
}

export function commissionOutputLink(output) {
  const destination = destinationFor(output?.kind);
  return destination && output.id ? { label: destination.label, to: destination.path + encodeURIComponent(output.id) } : null;
}
