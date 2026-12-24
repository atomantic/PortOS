// Runs and tracks the lyric check job for a project, refusing while alignment is running.
import { ServerError } from '../../../lib/errorHandler.js';
import { requireProject } from '../requireProject.js';
import { activeLyricVerify as active, getActiveLyricVerifyJobId, getReservedLyricAlignJobId } from './lyricJobRegistry.js';
import { createProjectJobRunner } from '../projects/projectJobRunner.js';
import { mutateProjectRecord } from '../projects/projects.js';
import { musicVideoEvents } from '../events.js';
import { isHandTimedLine } from '../../../lib/musicVideo/musicVideoManualWords.js';
import { verifyLyricSheet, verifyPrerequisites } from './lyricVerify.js';
import { songSourceKey } from '../../../lib/musicVideo/musicVideoSongSource.js';

const fingerprint = project => JSON.stringify([songSourceKey(project), project.vocalStemFilename, project.vocalStemMasterFilename, project.lyricCues]);
const runner = createProjectJobRunner({ label: 'Lyric check', onBusy: 'reuse', active });
const alignBusy = jobId => new ServerError('Lyric alignment is running.', { status: 409, code: 'LYRIC_ALIGN_BUSY', context: { jobId } });
const canceled = () => Object.assign(new Error('cancelled'), { canceled: true });
export const attachLyricVerifySseClient = runner.attachClient;
export const cancelLyricVerify = runner.cancel;
export async function startLyricVerify(projectId) {
  const running = getActiveLyricVerifyJobId(projectId);
  if (running) return { jobId: running, reused: true };
  const alignJobId = getReservedLyricAlignJobId(projectId);
  if (alignJobId) throw alignBusy(alignJobId);
  const project = await requireProject(projectId);
  const stem = await verifyPrerequisites(project);
  const racedAlignJobId = getReservedLyricAlignJobId(projectId);
  if (racedAlignJobId) throw alignBusy(racedAlignJobId);
  // A start that raced this one resolves to the running job.
  return runner.start(projectId, async ({ signal, broadcast, job }) => {
    broadcast({ type: 'progress', stage: 'preparing' });
    const result = await verifyLyricSheet(project, stem, { signal, isCancelled: () => signal.aborted, onProgress: frame => broadcast({ type: 'progress', ...frame }) });
    if (signal.aborted) throw canceled();
    const fresh = await requireProject(projectId);
    if (fingerprint(fresh) !== fingerprint(project) || await verifyPrerequisites(fresh) !== stem) {
      throw new ServerError('The song or lyrics changed during the check. Run it again.', { status: 409, code: 'LYRIC_VERIFY_CHANGED' });
    }
    if (signal.aborted) throw canceled();
    // Past the last cancel check: a cancel is refused while the cues are saved.
    job.committing = true;
    // A line the creator timed entirely by hand is never suspect, whatever the report says.
    const handTimed = new Set((fresh.lyricCues || []).filter(isHandTimedLine).map(cue => cue.id));
    const misplaced = new Set((result.misplacedCues || []).map(cue => cue.cueId).filter(id => !handTimed.has(id)));
    const unconfirmed = new Set((result.uncheckedCues || []).map(cue => cue.cueId));
    // Lines the check could not hear stay on the director's listen list until confirmed by a later check or by hand.
    const changes = cue => misplaced.has(cue.id) || unconfirmed.has(cue.id) || cue.unconfirmed === true;
    let saved = fresh;
    if ((fresh.lyricCues || []).some(changes)) {
      const outcome = await mutateProjectRecord(projectId, current => {
        if (fingerprint(current) !== fingerprint(project)) throw new ServerError('The song or lyrics changed during the check. Run it again.', { status: 409, code: 'LYRIC_VERIFY_CHANGED' });
        return { project: { ...current,
          lyricCues: current.lyricCues.map(cue => {
            if (!changes(cue)) return cue;
            const { unconfirmed: _cleared, ...rest } = cue;
            return { ...rest, ...(misplaced.has(cue.id) ? { suspect: true } : {}), ...(unconfirmed.has(cue.id) ? { unconfirmed: true } : {}) };
          }),
          // Only a misplaced line invalidates the verification; an unheard line teaches the check nothing about timing.
          ...(misplaced.size && current.productionReview?.draft ? { productionReview: { ...current.productionReview,
            draft: { ...current.productionReview.draft, timingStatus: 'provisional' }, alignmentBasis: null } } : {}),
        } };
      });
      saved = outcome.project;
      // The cues are saved: a listener that throws must not turn this check into a failure.
      try { musicVideoEvents.emit('dev-artifact', { projectId, artifactId: null, project: saved }); } catch (err) {
        console.error(`❌ Lyric check dev-artifact listener failed: ${err?.message || err}`);
      }
    }
    return { result, project: saved };
  });
}
