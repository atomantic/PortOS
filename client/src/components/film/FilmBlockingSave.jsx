// Save the open shot's 3D blocking for a generator: the frame at the playhead as a layout still, or the whole shot as a rehearsal clip (#28668).

import { useState } from 'react';
import useSseJobSlot from '../../hooks/useSseJobSlot.js';
import { cancelFilmBlockingRender, filmBlockingRenderEventsUrl, getFilmBlockingRender, startFilmBlockingRender } from '../../services/apiFilm';
import { MOTION_GUIDE_MAX_DURATION } from '../../../../server/lib/musicVideo/musicVideoGreyboxMotion.js';
import JobProgress from '../ui/JobProgress.jsx';

const note = 'text-[11px] text-port-text-muted';
// The server's last stage. The result is being saved then, so it can no longer be canceled.
const FILING = 'Adding it to the shot';
const SAVED = {
  still: 'Layout still saved. It stays out of the cut.',
  clip: 'Rehearsal clip saved, with its first frame as a still. Both stay out of the cut.',
};

/**
 * `revision` is the saved draft, which is what the server draws, and `at` the playhead as a fraction of the shot. `blocked` says why the
 * saved draft is not what is on screen, and `waiting` is true while the blocking itself saves. `onStart()` runs when a render is asked for.
 * `onUseLayout(shotId, filename)` and `onBorrowMotion(shotId, filename)` are the next steps. Mount it with a key per shot: its job and its
 * result belong to one.
 */
export default function FilmBlockingSave({ workId, shot, revision, at, blocked = null, waiting = false, onStart, onUseLayout, onBorrowMotion }) {
  const shotId = shot.sceneId;
  const [saved, setSaved] = useState(null);
  const [refusal, setRefusal] = useState(null);
  const refused = (message) => { setRefusal(message); return true; };
  const job = useSseJobSlot({
    findActive: () => getFilmBlockingRender(workId, shotId, { silent: true, hostControlOptional: true }),
    startRequest: (what) => startFilmBlockingRender(workId, shotId, {
      what, ...(what === 'still' ? { at } : {}),
      draftVersionId: revision.id, expectedContentHash: revision.contentHash, expectedPrevizRevision: revision.previz?.revision ?? null,
    }, { silent: true }),
    eventsUrl: (jobId) => filmBlockingRenderEventsUrl(workId, shotId, jobId),
    cancelRequest: (jobId, options) => cancelFilmBlockingRender(workId, shotId, jobId, options),
    onKickoffError: (error) => refused(error.message || 'Could not start the 3D render.'),
    onErrorFrame: (frame) => refused(frame.error || 'The 3D render failed.'),
    onComplete: ({ what, filename }) => setSaved({ what, filename }),
    canceledMessage: '3D render canceled',
    lostConnectionMessage: 'Lost the connection to the 3D render. Its result appears in the takes of the shot when it is ready.',
  });
  const save = (what) => { setSaved(null); setRefusal(null); onStart?.(); job.start(what); };
  const held = Boolean(blocked) || waiting;
  const tooLong = shot.endSec - shot.startSec > MOTION_GUIDE_MAX_DURATION;
  // The page reads the filed take a moment after the job ends. Without it there is nothing to start from.
  const filed = saved && shot.takes?.some((take) => take.filename === saved.filename);
  const next = saved && (saved.what === 'clip'
    ? { label: 'Borrow its motion', run: onBorrowMotion } : { label: 'Use as layout start frame', run: onUseLayout });

  return (
    <section aria-label="Save this blocking for a generator" className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className="port-studio-btn" disabled={held || job.active} onClick={() => save('still')}
          title={waiting ? 'Saving the blocking…' : 'Draw the frame at the playhead. A clip can start from it as a layout.'}>
          Save this frame as a layout
        </button>
        <button type="button" className="port-studio-btn" disabled={held || job.active || tooLong} onClick={() => save('clip')}
          title={waiting ? 'Saving the blocking…' : 'Draw the whole shot as a silent clip. A generator can follow its movement.'}>
          Save as a rehearsal clip
        </button>
      </div>
      {blocked && <p className={note}>{blocked}</p>}
      {!blocked && tooLong && <p className={note}>{`A rehearsal clip can be up to ${MOTION_GUIDE_MAX_DURATION} s. Split the shot, or save single frames.`}</p>}
      {job.active && (
        <JobProgress className="text-xs" icon={null} label={job.stage || 'Preparing the 3D scene'} percent={job.percent} barLabel="3D render progress"
          onCancel={job.cancel} cancelClassName="port-studio-btn" cancelAriaLabel="Cancel the 3D render" cancelDisabled={job.pending || job.stage === FILING} />
      )}
      {refusal && <p role="alert" className="text-[11px] text-port-error">{refusal}</p>}
      {saved && (
        <div className="flex flex-wrap items-center gap-1.5">
          <p role="status" className={note}>{SAVED[saved.what]}</p>
          <button type="button" className="port-studio-btn" disabled={!filed || held} onClick={() => next.run(shotId, saved.filename)}>{next.label}</button>
        </div>
      )}
    </section>
  );
}
