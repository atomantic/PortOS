import { Fragment, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Play, Save, ScrollText } from '../../icons';
import JobProgress from '../../ui/JobProgress.jsx';
import toast from '../../ui/Toast';
import { cancelMusicVideoShotCodeRender, getMusicVideoShotCodeLog } from '../../../services/apiMusicVideo.js';
import { shotCodeClip } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { shotCodeCommandProblem } from '../../../../../server/lib/musicVideo/musicVideoShotCodeCommand.js';
import { BLENDER_EXECUTION_PATH } from '../../../lib/blenderModels.js';
import { isBlenderJobActive } from '../../../lib/musicVideoBlender.js';
import JobElapsed from '../blender/JobElapsed.jsx';
import JobLog from '../blender/JobLog.jsx';
import { buttonCls, noticeCls, primaryCls } from '../blender/blenderStyles.js';
import { saveCodeDrafts } from './codeDrafts.js';

const COMMAND = {
  none: 'Say above how to run the code first.',
  out: 'Write {out} above, where the command names its movie.',
};

/** What Render would do now to the clip of the version in use, and whether that is worth a warning. */
function aboutClip(scene, version, changed) {
  if (!shotCodeClip(scene, version.id)) return [`Version ${version.number} is not drawn yet${scene.videoHistoryId ? ', so the shot still plays the clip it had' : ''}.`];
  if (changed === 'own') return ['The code changed after its clip was drawn. Render draws a new one in its place.', true];
  if (changed === 'shared') return ['Files that all shots share changed after its clip was drawn. Render draws a new one in its place.', true];
  return [`The new movie takes the place of Version ${version.number}'s clip.`];
}

/**
 * Draws the shot from the version of its code in use: the button, or what keeps it from working, then how far the
 * command is and what it printed. `unsaved` are the paths it would read that have unsaved edits, `incomplete` says
 * that some files are not here. `onRender(run)` starts it and resolves to `{ job }`.
 * `onOpenFile(path)` opens a dirty file so the creator can inspect or edit it directly from the render row.
 */
export default function ShotCodeRender({ code, scene, version, incomplete, unsaved, onRender, onOpenFile = null }) {
  const [starting, setStarting] = useState(false);
  const [savingAndRendering, setSavingAndRendering] = useState(false);
  const [refusal, setRefusal] = useState(null); // the error of the last press
  const [canceling, setCanceling] = useState(null); // the id of a job
  const [logOpen, setLogOpen] = useState(false);
  const job = code.jobs.findLast((entry) => entry.sceneId === scene.sceneId && entry.version === version.id);
  const active = isBlenderJobActive(job);
  const problem = shotCodeCommandProblem(version.run);
  const executionNotReady = code.execution?.ready === false;
  const hardBlocker = COMMAND[problem]
    || (incomplete && 'Some of its files are not on this machine.')
    || (executionNotReady && 'Local code execution needs Trusted local mode.');
  const hasUnsaved = unsaved.length > 0;
  const [about, warns] = aboutClip(scene, version, code.changed[scene.sceneId]?.[version.id]);

  const start = async () => {
    setStarting(true);
    setRefusal(null);
    try {
      code.hearJob((await onRender(version.run)).job);
    } catch (err) {
      if (!err?.toasted) setRefusal(err);
    } finally {
      setStarting(false);
    }
  };
  const saveAndRender = async () => {
    setSavingAndRendering(true);
    setRefusal(null);
    try {
      const { remaining } = await saveCodeDrafts(code.projectId, unsaved);
      await code.refetch?.();
      if (remaining.length > 0) {
        onOpenFile?.(remaining[0]);
        setRefusal(new Error('Newer unsaved edits remain. Review and save them before rendering.'));
        return;
      }
      code.hearJob((await onRender(version.run)).job);
    } catch (err) {
      if (err?.failedPath) onOpenFile?.(err.failedPath);
      if (!err?.toasted) setRefusal(err);
    } finally {
      setSavingAndRendering(false);
    }
  };
  const cancel = () => {
    setCanceling(job.id);
    cancelMusicVideoShotCodeRender(code.projectId, job.id, { silent: true }).catch((err) => {
      setCanceling(null);
      toast.error(err?.message || 'Could not cancel');
    });
  };
  const busy = starting || savingAndRendering;

  return (
    <div className="min-w-0 space-y-1.5 text-xs text-port-text-muted">
      {executionNotReady && !active && (
        <div role="status" className={`${noticeCls} space-y-1`}>
          <p className="break-words">
            Local code execution is not enabled yet. Music Video shot code runs locally on this machine and requires Trusted local mode.
          </p>
          <Link to={BLENDER_EXECUTION_PATH} className="text-port-accent hover:underline">Local execution settings</Link>
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {active ? (
          <JobProgress label={job.status === 'queued' ? 'Waiting for its turn' : `Drawing Version ${version.number}`} percent={Number.isFinite(job.progress) ? job.progress * 100 : null}
            detail={<JobElapsed job={job} />} barLabel="How far the movie is" onCancel={cancel} cancelDisabled={canceling === job.id} cancelLabel={canceling === job.id ? 'Canceling…' : 'Cancel'} cancelClassName={buttonCls} />
        ) : !hardBlocker && hasUnsaved ? (
          <>
            <button type="button" className={primaryCls} disabled={busy} onClick={saveAndRender}>
              <Save size={14} aria-hidden="true" /> {savingAndRendering ? 'Saving & starting…' : 'Save and render'}
            </button>
            <span className="min-w-0 flex-1 basis-48">
              Unsaved changes in{' '}
              {unsaved.map((filePath, index) => {
                const label = filePath.split('/').at(-1);
                return (
                  <Fragment key={filePath}>
                    {index > 0 && (index === unsaved.length - 1 ? ' and ' : ', ')}
                    {onOpenFile ? (
                      <button type="button" onClick={() => onOpenFile(filePath)} title={filePath} className="font-mono text-port-accent hover:underline">
                        {label}
                      </button>
                    ) : (
                      <span className="font-mono">{label}</span>
                    )}
                  </Fragment>
                );
              })}
              . Save and render, or inspect each file first.
            </span>
          </>
        ) : (
          <>
            <button type="button" className={primaryCls} disabled={busy || !!hardBlocker} onClick={start}>
              <Play size={14} aria-hidden="true" /> {starting ? 'Starting…' : 'Render'}
            </button>
            <span className={`min-w-0 flex-1 basis-48 ${!hardBlocker && warns ? 'text-port-warning' : ''}`}>{hardBlocker || about}</span>
          </>
        )}
      </div>
      {active && job.line && <p className="truncate font-mono text-[11px]" title={job.line}>{job.line}</p>}
      {refusal && !active && (
        <div role="alert" className={`${noticeCls} space-y-1`}>
          <p className="break-words">{refusal.message || 'Could not start'}</p>
          {refusal.code === 'MUSIC_VIDEO_CODE_EXECUTION' && <Link to={BLENDER_EXECUTION_PATH} className="text-port-accent hover:underline">Local execution settings</Link>}
        </div>
      )}
      {!active && !refusal && job?.status === 'error' && <p role="alert" className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-port-error">{job.error}</p>}
      {job?.startedAt && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2">
          {job.status === 'done' && <span>Drawn in <JobElapsed job={job} /></span>}
          {job.status === 'canceled' && <span>Canceled</span>}
          <button type="button" aria-expanded={logOpen} onClick={() => setLogOpen(!logOpen)}
            className="inline-flex min-h-[44px] items-center gap-1 text-port-accent hover:underline pointer-fine:sm:min-h-0">
            <ScrollText size={12} aria-hidden="true" /> {logOpen ? 'Hide log' : 'Show log'}
          </button>
        </div>
      )}
      {logOpen && job?.startedAt && (
        <JobLog key={job.id} title={`Version ${version.number}`} revision={job.status} read={() => getMusicVideoShotCodeLog(code.projectId, job.id, { silent: true })} />
      )}
    </div>
  );
}
