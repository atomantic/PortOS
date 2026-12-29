/** Bind a commission's selected renderers and gallery inputs to one authorized, running plan step. */

import { OPENING_FRAME, sheetStepId } from '../../lib/creative/commissionProduction.js';
import { resolveGalleryImage } from '../../lib/pathSafety.js';

const sheetRoles = { character: 'sheet:single', place: 'sheet:environment', object: 'sheet:product' };

function finishedImage(project, stepId) {
  const step = project.plan.steps.find(s => s.stepId === stepId);
  const filename = step?.result?.filename || (step?.result?.jobId && `${step.result.jobId}.png`);
  if (step?.status !== 'done' || !filename || !resolveGalleryImage(filename)) {
    throw new Error(`The image from ${stepId} is unavailable. Restore the image before resuming.`);
  }
  return filename;
}

export function productionRender(project, stepId, kind, params) {
  const production = project.commissionProduction;
  const step = project.plan?.steps.find(s => s.stepId === stepId);
  if (!project.commissionId || step?.status !== 'running' || project.status !== 'rendering') {
    throw new Error('Commission production requires its own running step.');
  }
  if (kind === 'video') {
    if (production.openingFrame) params = { ...params, mode: 'image', sourceImagePath: resolveGalleryImage(finishedImage(project, OPENING_FRAME)) };
    return { project, params };
  }
  const sheet = production.subjects.find((s, index) => s.sheet && stepId === sheetStepId(index));
  const inputs = sheet ? [sheet.thumbnail] : production.subjects.map((s, index) =>
    s.sheet ? finishedImage(project, sheetStepId(index)) : s.thumbnail);
  const subjects = inputs.filter(Boolean).map(filename => ({ kind: 'image', filename }));
  const reference = sheet || stepId === OPENING_FRAME;
  const pin = sheet?.type === 'character' && production.castSheets ? production.castSheets : production.references;
  // The final image carries its own pin. Auto on a reference follows the install's image defaults.
  const image = reference ? (pin && pin.mode !== 'auto' ? pin : null) : project.renderBackend?.image;
  const renderProject = {
    ...project,
    aspectRatio: sheet ? '16:9' : project.aspectRatio,
    renderBackend: { ...project.renderBackend, image },
    styleReferenceImages: [...subjects, ...(sheet?.sample?.image ? [sheet.sample.image] : []), ...(project.styleReferenceImages || [])],
  };
  if (sheet?.ingredientId) {
    params = { ...params, catalogAttach: { ingredientId: sheet.ingredientId, kind: 'reference', role: sheetRoles[sheet.type] } };
  }
  return { project: renderProject, params };
}
