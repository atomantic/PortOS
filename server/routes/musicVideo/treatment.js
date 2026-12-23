/**
 * Music Video Audio Analysis, Planning, Treatment, Sequence Takes, and Making-Of Routes.
 *
 * Mounted on `/api/music-video` from `routes/musicVideo/index.js`.
 */

import {
  musicVideoMakingOfSelectionSchema,
  musicVideoManualAnalysisSchema,
  musicVideoPlanRequestSchema,
  musicVideoSectionsEditSchema,
  musicVideoSequenceRenderSchema,
  musicVideoSequenceTakeSchema,
  musicVideoTreatmentApplySchema,
  musicVideoTreatmentCompileSchema,
  musicVideoTreatmentSyncShotSheetSchema,
  musicVideoTreatmentUpdateSchema,
} from '../../lib/musicVideo/routeValidation/project.js';
import { Router } from '../../lib/http/index.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { setProjectAnalysis, setProjectSections } from '../../services/musicVideo/projects/projects.js';
import { requireProject } from '../../services/musicVideo/requireProject.js';
import { analyzeAudioFileManual, buildManualAnalysisFromCached } from '../../lib/audioAnalysis.js';
import { analyzeProjectSong, resolveProjectAudioPath, setSectionsFromLyrics } from '../../services/musicVideo/projects/projectAudio.js';
import { planProject } from '../../services/musicVideo/planner.js';
import { updateTreatment, compileTreatment, previewTreatmentApply, applyTreatment, syncTreatmentFromShotSheet } from '../../services/musicVideo/treatmentService.js';

const router = Router();

// Run the offline beat/tempo/section analysis and cache it on the project.
router.post('/:id/analyze', asyncHandler(async (req, res) => {
  res.json(await analyzeProjectSong(req.params.id));
}));

// Manual-tempo fallback: reuses cached sections/duration when present, decoding only if absent.
router.post('/:id/analyze/manual', asyncHandler(async (req, res) => {
  const { bpm, offsetSec } = validateRequest(musicVideoManualAnalysisSchema, req.body);
  const project = await requireProject(req.params.id);
  const cached = project.audioAnalysis;
  const analysis = cached && Array.isArray(cached.sections) && typeof cached.durationSec === 'number'
    ? buildManualAnalysisFromCached(cached, { bpm, offsetSec })
    : await analyzeAudioFileManual(await resolveProjectAudioPath(project), { bpm, offsetSec });
  if (!analysis) {
    throw new ServerError('Could not analyze audio (decode failed or ffmpeg unavailable)', { status: 422, code: 'ANALYZE_FAILED' });
  }
  const updated = await setProjectAnalysis(project.id, analysis, project);
  res.json(updated);
}));

// Director's edit of the song map: gapless {label,startSec,endSec}[] tiling the song.
router.patch('/:id/analyze/sections', asyncHandler(async (req, res) => {
  const { sections } = validateRequest(musicVideoSectionsEditSchema, req.body);
  res.json(await setProjectSections(req.params.id, sections));
}));

// "Use lyric sections": take the boundaries from the aligned lyric sheet.
router.post('/:id/analyze/sections/lyrics', asyncHandler(async (req, res) => {
  res.json(await setSectionsFromLyrics(req.params.id));
}));

// Autonomous shot planner (#1855): seed one editable scene per analyzed audio section.
router.post('/:id/plan', asyncHandler(async (req, res) => {
  const { seedPrompts, providerId, model, effort, mode, sectionIndexes } = validateRequest(musicVideoPlanRequestSchema, req.body || {});
  const result = await planProject(req.params.id, { seedPrompts, providerId, model, effort, mode: mode ?? 'require', sectionIndexes });
  res.json(result);
}));

// --- Pre-production treatment (#8980) ---
// Every write names the revision it was made against; a stale one is a 409.
router.patch('/:id/treatment', asyncHandler(async (req, res) => {
  const patch = validateRequest(musicVideoTreatmentUpdateSchema, req.body);
  res.json(await updateTreatment(req.params.id, patch));
}));

// Compile is an explicit user action; `useAi: false` drafts deterministically.
router.post('/:id/treatment/compile', asyncHandler(async (req, res) => {
  const options = validateRequest(musicVideoTreatmentCompileSchema, req.body);
  res.json(await compileTreatment(req.params.id, options));
}));

router.get('/:id/treatment/apply-preview', asyncHandler(async (req, res) => {
  res.json(await previewTreatmentApply(req.params.id));
}));

// Preview (`dryRun`) or queue one planned run as a single request; the clip is cut onto its scenes on completion.
router.post('/:id/sequence-coverage/render', asyncHandler(async (req, res) => {
  const body = validateRequest(musicVideoSequenceRenderSchema, req.body ?? {});
  const { submitSequenceCoverage } = await import('../../services/musicVideo/sequenceCoverage.js');
  const result = await submitSequenceCoverage(req.params.id, body);
  res.status(result.dryRun ? 200 : 202).json(result);
}));

// #16128: plan (`dryRun`) or queue one hosted take across consecutive shots.
router.post('/:id/sequence-takes', asyncHandler(async (req, res) => {
  const body = validateRequest(musicVideoSequenceTakeSchema, req.body ?? {});
  const { sequenceTake } = await import('../../services/musicVideo/sequenceTakes.js');
  const result = await sequenceTake(req.params.id, body);
  res.status(result.dryRun ? 200 : 202).json(result);
}));

router.post('/:id/treatment/apply', asyncHandler(async (req, res) => {
  const options = validateRequest(musicVideoTreatmentApplySchema, req.body);
  res.json(await applyTreatment(req.params.id, options));
}));

// Deterministic: copy focal subject, camera medium and type-region rules from the shot sheet.
router.post('/:id/treatment/sync-shot-sheet', asyncHandler(async (req, res) => {
  const options = validateRequest(musicVideoTreatmentSyncShotSheetSchema, req.body);
  res.json(await syncTreatmentFromShotSheet(req.params.id, options));
}));

// Local making-of compilation. The preview digest binds download to the exact
// reviewed metadata, content, rights declarations and explicit asset selection.
router.get('/:id/making-of/catalog', asyncHandler(async (req, res) => {
  const { getMakingOfCatalog } = await import('../../services/musicVideo/makingOf.js');
  res.json(await getMakingOfCatalog(req.params.id));
}));

router.post('/making-of/preview', asyncHandler(async (req, res) => {
  const input = validateRequest(musicVideoMakingOfSelectionSchema, req.body ?? {});
  const { compileMakingOf } = await import('../../services/musicVideo/makingOf.js');
  res.json(await compileMakingOf(input));
}));

router.post('/making-of/export', asyncHandler(async (req, res) => {
  const input = validateRequest(musicVideoMakingOfSelectionSchema, req.body ?? {});
  const { compileMakingOf } = await import('../../services/musicVideo/makingOf.js');
  const { zip } = await compileMakingOf(input, { download: true });
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', 'attachment; filename="music-video-making-of.zip"');
  res.set('Cache-Control', 'no-store');
  res.send(zip);
}));

export default router;
