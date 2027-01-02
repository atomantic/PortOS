/** Build inspectable continuity prompt inputs and freeze the audit checklist at render admission. */

import { createHash } from 'node:crypto';
import { compileContinuity, resolveShotBindings } from '../../lib/continuity/continuityBindings.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { readContinuityLedger, loadContinuityScope, requireShot } from './ledger.js';
import { getContinuityReport, getContinuitySettings } from './reports.js';

export { compileContinuity };

export const reportFrameUrl = (jobId, filename) => `/api/continuity/reports/${jobId}/frames/${filename}`;

// A Film render's `filmShot` filing tag names its work, draft version and shot.
export function renderContinuityShot(body) {
  const tagged = body.musicVideo?.sceneId
    ? { kind: 'music-video', id: body.musicVideo.projectId, shotId: body.musicVideo.sceneId }
    : body.creativeDirector?.sceneId ? { kind: 'creative-director', id: body.creativeDirector.projectId, shotId: body.creativeDirector.sceneId }
      : body.filmShot?.shotId ? { kind: 'film', id: body.filmShot.workId, draftId: body.filmShot.draftId, shotId: body.filmShot.shotId } : null;
  const explicit = body.continuityShot;
  if (explicit && tagged && (explicit.kind !== tagged.kind || explicit.id !== tagged.id || explicit.shotId !== tagged.shotId
    || explicit.draftId !== tagged.draftId)) {
    throw new ServerError('The continuity ledger belongs to a different shot', { status: 400, code: 'CONTINUITY_SHOT_MISMATCH' });
  }
  return tagged ?? explicit ?? null;
}

/** Identity of the facts an audit checked, so a later report reader can tell they changed since. */
export const continuityFactsHash = (chips) => createHash('sha256')
  .update(JSON.stringify(chips.map(({ id, text, referenceImages, invariants, fromSeconds }) => [id, text, referenceImages, invariants, fromSeconds])))
  .digest('hex');

// A Film render whose draft or shot left the script is not filed as a take either
// (see writersRoom/film/takeHook.js), so it renders as an ordinary request with no continuity additions.
const filmShotGone = (shot, error) => shot.kind === 'film' && error?.code === 'NOT_FOUND';

/** Read the whole scope once when compiling render inputs for multiple shots. */
export function readRenderContinuityLedger(scope, context) {
  return isFileBackend() ? null : readContinuityLedger(scope, { context });
}

export async function continuityForRender(shot, { context, ledger, settings = false } = {}) {
  // The dev/test file backend has no ledger. Explicit ledger endpoints still
  // exercise real PostgreSQL through the dedicated DB suite.
  if (!shot || ledger === null || isFileBackend()) return null;
  try {
    context ??= await loadContinuityScope(shot);
    requireShot(context.shots, shot.shotId);
  } catch (error) {
    if (filmShotGone(shot, error)) return null;
    throw error;
  }
  const scoped = ledger
    ? { ...ledger, bindings: resolveShotBindings(ledger.bindings, ledger.shotIds, shot.shotId) }
    : await readContinuityLedger(shot, { shotId: shot.shotId, context });
  return {
    chips: compileContinuity(scoped),
    settings: settings ? await getContinuitySettings(shot) : null,
    previousShot: context.shots[scoped.shotIds.indexOf(shot.shotId) - 1],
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
