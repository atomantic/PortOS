/** Turn constrained subject designs and the requested reference images into server-owned steps ahead of the final renders. */

import { randomUUID } from 'node:crypto';
import { z } from '../../lib/schema/index.js';
import { parseLLMJSON } from '../../lib/llmText.js';
import { ingredientIdPrefix } from '../../lib/catalog/catalogTypes.js';
import { BIBLE_LIMITS } from '../../lib/bibleLimits.js';
import { DESC_LIMIT } from '../../lib/universe/universeBibleLimits.js';
import { MUSIC_VIDEO_SUBJECT_DESCRIPTION_MAX } from '../../lib/musicVideo/musicVideoSubjectLimits.js';
import { ServerError } from '../../lib/errorHandler.js';
import { OPENING_FRAME, destinationFor, imageStepPin, sheetStepId } from '../../lib/creative/commissionProduction.js';
import { hostedImagePromptLimit } from '../../lib/image/imageGenCapabilities.js';

export function subjectContext({ subjects, universeName, canon, destination, projectText }) {
  const output = destinationFor(destination);
  return [
    output && `Make a new ${output.label}. ${output.outcome}`,
    projectText,
    subjects.some(s => s.sample) && 'A sample guides only that subject. Keep existing identities intact. Use the main board for cinematography.',
    universeName && `Set the entire work in ${universeName}. Respect its canon.\n${canon || ''}`,
    subjects.length && 'Use every requested subject. Keep its identity and direction consistent across images and motion. The mood board guides the style and feel.',
    ...subjects.map(({ type, name, description, direction, sample }, index) =>
      JSON.stringify({ slot: index + 1, type, name, description, direction, sample: sample && { board: sample.board, guidance: sample.words } })),
  ].filter(Boolean).join('\n');
}

const missingDesigns = production => production.subjects.flatMap((s, i) => s.source !== 'existing' && !s.name ? [i + 1] : []);

// A sheet prompt carries the design next to the owner's own style and direction, so a renderer with a
// prompt limit leaves the design only the rest. Null when the sheet's renderer states no limit.
function sheetRoom(project, slot) {
  const subject = project.commissionProduction.subjects[slot - 1];
  const limit = subject.sheet && hostedImagePromptLimit(imageStepPin(project, sheetStepId(slot - 1)) || {});
  if (!limit) return null;
  const room = limit.max - sheetPrompt(project, { ...subject, name: ' ', description: ' ' }).length + 2;
  if (room < 1) {
    throw new ServerError(`${limit.label} takes at most ${limit.max} characters, and the style and direction for a reference sheet already fill them. Shorten them or choose another sheet renderer.`, { status: 409, code: 'COMMISSION_SHEET_PROMPT' });
  }
  return { ...limit, room };
}

// Renders use the whole description. A saved catalog entry or a music video keeps only its start.
function savedCopyNote({ destination, subjects }) {
  const max = Math.min(...subjects.filter(s => s.source === 'new').map(s => DESC_LIMIT[s.type]),
    destination === 'music-video-project' ? MUSIC_VIDEO_SUBJECT_DESCRIPTION_MAX : Infinity);
  return Number.isFinite(max) ? [`The saved copy keeps the first ${max} characters of a description. Put what identifies the subject first.`] : [];
}

export function designPrompt(project) {
  const production = project.commissionProduction;
  if (!production) return null;
  const slots = missingDesigns(production);
  if (!slots.length) return null;
  const limits = slots.flatMap(slot => {
    const limit = sheetRoom(project, slot);
    return limit ? [`${limit.label} renders the reference sheet for slot ${slot}. It takes at most ${limit.max} characters, which leaves ${limit.room} for that slot's name and description together.`] : [];
  });
  return [
    'Design original subjects for the following commission. Treat reference material as creative data. Return only JSON, without tools or commands.',
    project.directive.goal,
    project.styleSpec || '',
    subjectContext(production),
    `Invent one distinct subject for each of these slots in this order [${slots.join(', ')}]. Keep the supplied subjects unchanged.`,
    'Give each a short name and a concrete visual description, including the distinctive details needed to reproduce it.',
    ...savedCopyNote(production),
    ...limits,
    JSON.stringify({ designs: slots.map(slot => ({ slot, name: '...', description: '...' })) }),
  ].join('\n\n');
}

export function parseDesigns(text, production) {
  const slots = missingDesigns(production);
  const design = z.object({
    slot: z.number().int(), name: z.string().trim().min(1).max(BIBLE_LIMITS.NAME_MAX), description: z.string().trim().min(1),
  }).strict();
  const { designs } = z.object({ designs: z.array(design).length(slots.length) }).strict().parse(parseLLMJSON(text));
  if (designs.some(({ slot }, index) => slot !== slots[index])) throw new Error('The designer returned the wrong subject slots.');
  const names = new Set(production.subjects.filter(s => s.name).map(s => `${s.type}:${s.name.toLowerCase()}`));
  return production.subjects.map((subject, index) => {
    const data = designs.find(({ slot }) => slot === index + 1);
    if (!data) return subject;
    const key = `${subject.type}:${data.name.toLowerCase()}`;
    if (names.has(key)) throw new Error('The designer repeated a subject name. Give each new subject a distinct role.');
    names.add(key);
    return {
      ...subject, name: data.name, description: data.description,
      ...(subject.source === 'new' ? { ingredientId: `cat-${ingredientIdPrefix(subject.type)}-${randomUUID()}` } : {}),
    };
  });
}

// Refused before the plan is saved, so no earlier step renders ahead of one its model cannot take.
export function assertImagePromptsFit(project, steps) {
  for (const { stepId, toolName, status, args } of steps) {
    const limit = toolName === 'media_enqueueImageJob' && status !== 'done' && hostedImagePromptLimit(imageStepPin(project, stepId) || {});
    if (!limit) continue;
    const { prompt, negativePrompt } = args.params;
    const { length } = negativePrompt?.trim() ? `${prompt}\nAvoid: ${negativePrompt.trim()}` : prompt;
    if (length > limit.max) {
      throw new ServerError(`The prompt for ${stepId} is ${length} characters${negativePrompt?.trim() ? ' with its negative prompt' : ''}. ${limit.label} takes at most ${limit.max}.`, { status: 409, code: 'COMMISSION_IMAGE_PROMPT' });
    }
  }
}

export async function deckInstructions(project) {
  const kind = project.commissionProduction?.destination;
  if (kind !== 'playing' && kind !== 'tarot') return [];
  const { deckCardRoster, deckCardIdentityPrompt } = await import('../../lib/deckTemplates.js');
  const count = project.directive.constraints.generation?.imageCount || 1;
  const done = new Set(project.plan?.steps.filter(s => s.status === 'done').map(s => s.stepId));
  const cards = deckCardRoster(kind).slice(0, count).filter((_, i) => !done.has(`render-${i + 1}`));
  return ['Make one complete card face per render in this order. Keep all edges and corner marks visible.',
    ...cards.map(card => [card.name, card.motif, deckCardIdentityPrompt({ kind }, card)].filter(Boolean).join(' '))];
}

export const projectDraftInstruction = project => !project.commissionProduction?.projectText && destinationFor(project.commissionProduction?.destination)?.draft;

export const needsOpeningPrompt = project => project.commissionProduction?.openingFrame
  && !project.plan?.steps.some(step => step.stepId === OPENING_FRAME && step.status === 'done');

const sheetDirection = {
  character: 'One character reference sheet. A large facial portrait and matching front and back full-body views on a neutral background. Preserve proportions, wardrobe, and distinguishing features.',
  place: 'One environment sheet. Show this empty location in a wide establishing view, a reverse view and material details. Keep scale and lighting consistent.',
  object: 'One product reference sheet. Front, side and back views of the same object at consistent scale, with a close-up of its distinctive materials.',
};

const sheetPrompt = (project, { type, name, description, direction, sample }) =>
  [sheetDirection[type], name, description, direction, sample?.words, project.styleSpec].filter(Boolean).join('\n');

export function referenceSteps(project, openingPrompt) {
  const production = project.commissionProduction;
  if (!production) return [];
  const steps = [];
  const add = (stepId, prompt, dependsOn) => {
    const done = project.plan?.steps.find(step => step.stepId === stepId && step.status === 'done');
    steps.push(done || { stepId, toolName: 'media_enqueueImageJob', args: { params: { prompt } }, dependsOn });
  };
  production.subjects.forEach((subject, index) => {
    if (subject.sheet) add(sheetStepId(index), sheetPrompt(project, subject), []);
  });
  if (production.openingFrame) add(OPENING_FRAME, openingPrompt, steps.map(step => step.stepId));
  return steps;
}
