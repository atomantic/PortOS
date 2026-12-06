/** Build inspectable continuity prompt inputs and freeze the audit checklist at render admission. */

import { compileContinuity } from '../../lib/continuity/continuityBindings.js';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS } from '../../lib/fileUtils.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { readContinuityLedger, loadContinuityScope } from './ledger.js';
import { getContinuityReport, getContinuitySettings } from './reports.js';

export { compileContinuity };

export const reportFrameDirectory = () => join(PATHS.data, 'continuity-audits');
export const reportFrameUrl = (jobId, filename) => `/api/continuity/reports/${jobId}/frames/${filename}`;

export function renderContinuityShot(body) {
  const tagged = body.musicVideo?.sceneId
    ? { kind: 'music-video', id: body.musicVideo.projectId, shotId: body.musicVideo.sceneId }
    : body.creativeDirector?.sceneId ? { kind: 'creative-director', id: body.creativeDirector.projectId, shotId: body.creativeDirector.sceneId } : null;
  const explicit = body.continuityShot;
  if (explicit && tagged && (explicit.kind !== tagged.kind || explicit.id !== tagged.id || explicit.shotId !== tagged.shotId)) {
    throw new ServerError('The continuity ledger belongs to a different shot', { status: 400, code: 'CONTINUITY_SHOT_MISMATCH' });
  }
  return tagged ?? explicit ?? null;
}

export async function continuityForRender(shot, { context, settings = false } = {}) {
  // The dev/test file backend has no ledger. Explicit ledger endpoints still
  // exercise real PostgreSQL through the dedicated DB suite.
  if (!shot || isFileBackend()) return null;
  context ??= await loadContinuityScope(shot);
  const ledger = await readContinuityLedger(shot, { shotId: shot.shotId, context });
  return {
    chips: compileContinuity(ledger),
    settings: settings ? await getContinuitySettings(shot) : null,
    previousShot: context.shots[ledger.shotIds.indexOf(shot.shotId) - 1],
  };
}

export const continuityClipId = (shot) => shot?.videoHistoryId || shot?.renderedJobId || null;

export async function verifiedPreviousFrame(previousShot) {
  const assetId = continuityClipId(previousShot);
  if (!assetId) return null;
  const report = await getContinuityReport({ assetId });
  const frame = report?.status === 'pass' && report.frames.at(-1);
  return frame ? { jobId: report.jobId, filename: frame.filename } : null;
}

export function applyContinuityText(params, chips, files = []) {
  if (!chips?.length) return params;
  const sent = new Set(files);
  const additions = chips.map(({ id, label, text, referenceImages }) => ({
    id: `continuity-${id}`, label, text,
    referenceImages: referenceImages.filter(filename => sent.has(filename)),
  }));
  return {
    ...params,
    prompt: [params.prompt, ...additions.map(addition => addition.text)].join('\n\n'),
    promptAdditions: [...(params.promptAdditions ?? []), ...additions],
  };
}

export function selectContinuityReferences(chips, available, alreadySent = []) {
  const requested = [...new Set(chips.flatMap(chip => chip.referenceImages))];
  const existing = new Set(alreadySent);
  return [
    ...requested.filter(filename => existing.has(filename)),
    ...requested.filter(filename => !existing.has(filename)).slice(0, Math.max(0, available)),
  ];
}
