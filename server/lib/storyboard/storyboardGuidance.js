/**
 * Clip from a storyboard panel: `storyboardGuidanceText` names the panel as layout/blocking guidance
 * (never the first frame, never its sketch look) and the references as the look.
 *
 * `storyboardGuidanceAddition` is its visible prompt chip. `falClipReferenceAddition` names a clip's
 * ordered references and loose opening frame; `falReferenceImageName`, `falStoryboardGuidanceProblem`,
 * `FAL_STORYBOARD_GUIDANCE_MODEL`, `STORYBOARD_GUIDANCE_MAX_REFERENCES`. Shared by the Grok and fal
 * lanes.
 *
 * The prompt contract for a clip rendered from a storyboard panel (Adam,
 * 2026-10-31): the panel is layout guidance, never the first frame, and the
 * reference images set the cinematic look. Shared by every lane that renders
 * such a clip (Grok image-first, fal reference-to-video) so each names the two
 * roles the same way, and listed as a visible prompt addition (#11317).
 * Browser-safe (no zod), like the other lib modules the client may import.
 */

import { falReferenceImageName } from '../falVideoModels.js';

export { falReferenceImageName };

export const STORYBOARD_GUIDANCE_ADDITION_ID = 'storyboard-guidance';
// Storyboard-guided clips reserve their own reference budget for the video model.
export const STORYBOARD_GUIDANCE_MAX_REFERENCES = 4;
// The fal model a storyboard-guided clip uses when the request names none.
export const FAL_STORYBOARD_GUIDANCE_MODEL = 'bytedance/seedance-2.5/reference-to-video';

const nameList = (names) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/**
 * What a model is told about each input image. `guidance` and `references`
 * are the names the model knows the images by (a file path for an agent, a
 * prompt token such as @Image1 for a reference model).
 */
export function storyboardGuidanceText({ guidance, references = [] }) {
  const lines = [
    `${guidance} is a storyboard panel: use it only for the layout, framing, camera angle and blocking (who is where, doing what). It is not the first frame. Never copy its drawing style: no pencil or marker lines, flat gray tones, arrows, motion marks or blank faces.`,
    references.length
      ? `${nameList(references)} set the look: the people's likeness and wardrobe, the location and the photographic style. Build a cinematic, photographic shot that matches ${references.length === 1 ? 'it' : 'them'}.`
      : 'Build a cinematic, photographic shot from the prompt.',
  ];
  return lines.join('\n');
}

/** The gallery basename of the first frame a storyboard clip was animated from (videoGen/grok.js), or null. */
export const storyboardFirstFrameFile = (result) => (typeof result?.firstFrameFile === 'string' && /^[^/\\]+\.png$/i.test(result.firstFrameFile)
  ? result.firstFrameFile : null);

/** The labeled addition a storyboard-guided render records and the compose screen shows. */
// The modelInput.promptAddition shape, built here so the module stays browser-safe (it imports no zod).
export const storyboardGuidanceAddition = (text) => ({ id: STORYBOARD_GUIDANCE_ADDITION_ID, label: 'Storyboard panel as guidance', text: text.trim() });

/** A clip's reference labels, in the same order as the provider's image list. */
export function falClipReferenceAddition(model, references = [], { hasImage = true, prompt = '' } = {}) {
  if (!model?.referenceImages) return null;
  const looseStart = hasImage && !model.image;
  const firstName = looseStart ? falReferenceImageName(model, 0) : null;
  const lines = looseStart && !prompt.includes(`${firstName} is the opening frame`)
    ? [`Use ${firstName} as the opening view.`] : [];
  const offset = looseStart ? 1 : 0;
  for (const [index, ref] of references.entries()) {
    const label = String(ref.label || ref.role || 'visual reference').replace(/\s+/g, ' ').trim();
    lines.push(`${falReferenceImageName(model, index + offset)} is the reference for ${label}.`);
  }
  return lines.length ? { id: 'clip-references', label: 'Clip references', text: lines.join(' ') } : null;
}

/**
 * Explicit `@ImageN` references in `prompt` that name no image the request sends, for a model that
 * names its images that way. `inputs` is the ordered image list actually planned, as
 * `{ label, role }` entries (start frame, panel, references). Plain "Image 8" prose, emails and other conventions are left alone.
 */
export function falReferenceTokenFindings(model, prompt, inputs = []) {
  const slotCount = inputs.length;
  const name = model?.referenceImages?.promptName;
  if (!name?.startsWith('@') || !/1$/.test(name) || typeof prompt !== 'string') return [];
  const stem = name.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const seen = new Set();
  const findings = [];
  // A word boundary before the "@" keeps an email address such as a@Image8.com out of it.
  for (const match of prompt.matchAll(new RegExp(`(?<!\\w)${stem}(\\d+)(?!\\d)`, 'g'))) {
    const index = Number(match[1]);
    if ((index >= 1 && index <= slotCount) || seen.has(match[0])) continue;
    seen.add(match[0]);
    findings.push({
      code: 'REFERENCE_SLOT_MISSING', token: match[0], index, slotCount,
      inputs: inputs.map(({ label, role }, i) => ({ name: falReferenceImageName(model, i), label, role })),
      message: `${match[0]} names an image this request does not send. It sends ${slotCount} image${slotCount === 1 ? '' : 's'}`
        + `${slotCount ? ` (${inputs.map(({ label }, i) => `${falReferenceImageName(model, i)}: ${label}`).join('; ')})` : ''}.`,
    });
  }
  return findings;
}

/** Why `model` cannot render from a storyboard panel, or null when it can. */
export function falStoryboardGuidanceProblem(model) {
  if (!model?.referenceImages) return `${model?.label || 'This fal.ai model'} takes no reference images. Pick a reference model such as Seedance 2.5 (reference) to render from a storyboard panel.`;
  if (model.image?.required) return `${model.label} always starts on its first image, so it cannot treat a storyboard panel as guidance.`;
  return null;
}
