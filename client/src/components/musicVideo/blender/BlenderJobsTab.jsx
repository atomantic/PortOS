import { useSearchParams } from '../../../lib/router/index.js';
import { ScrollText, Square } from '../../icons';
import Pill from '../../ui/Pill';
import ProgressBar from '../../ui/ProgressBar';
import {
  BLENDER_JOB_PARAM, blenderJobPercent, blenderJobStatusLabel, blenderJobTitle, isBlenderJobActive, sortBlenderJobs,
} from '../../../lib/musicVideoBlender.js';
import { jobStatusTone } from '../../../lib/jobStatusTone.js';
import { useFilmApi } from './FilmApiContext.jsx';
import { formatCount } from '../../../lib/formatters.js';
import { buttonCls } from './blenderStyles.js';
import JobElapsed from './JobElapsed.jsx';
import JobLog from './JobLog.jsx';
import FfmpegSettingsLink from '../../ui/FfmpegSettingsLink.jsx';

export { BLENDER_JOB_PARAM };

/**
 * Blender jobs for this film (or, through the model page's adapter, this model's builds; `emptyText`
 * replaces the film's empty note): the ones at work and waiting, then recently
 * finished ones, each with its progress, seconds per frame and time taken, a
 * Cancel while it can still be stopped, and its log. The job whose log is
 * open is `?bjob=<jobId>`. Jobs live in the server's memory: a restart
 * clears the list, and finished frames stay on disk.
 */
export default function BlenderJobsTab({ blender, emptyText = null }) {
  const { state, pending, projectId } = blender;
  const { getMusicVideoBlenderLog } = useFilmApi();
  const [searchParams, setSearchParams] = useSearchParams();
  const jobs = sortBlenderJobs(state.jobs);
  const requested = searchParams.get(BLENDER_JOB_PARAM);
  const selected = jobs.find((job) => job.id === requested) || null;
  const active = jobs.filter(isBlenderJobActive).length;
  const select = (id) => setSearchParams((previous) => {
    const next = new URLSearchParams(previous);
    if (id) next.set(BLENDER_JOB_PARAM, id); else next.delete(BLENDER_JOB_PARAM);
    return next;
  }, { replace: true });

  if (!jobs.length) {
    if (emptyText) return <p className="text-xs text-port-text-muted">{emptyText}</p>;
    // The list lives in the server's memory, so "none" may only mean "none since it started".
    return (
      <p className="text-xs text-port-text-muted">
        No jobs since PortOS last started. Syncs, shot renders and cuts appear here while they run and after they finish; the logs of
        earlier jobs stay in the workspace under <code className="font-mono">renders/logs</code>.
      </p>
    );
  }
  return (
    <div className="@container min-w-0 space-y-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-port-text-muted">
        <span>{formatCount(active)} running or queued · {formatCount(jobs.length - active)} finished</span>
        {active > 0 && (
          <button type="button" className={buttonCls} disabled={!!pending['cancel:all']} onClick={() => blender.cancelAll()}>
            <Square size={14} aria-hidden="true" /> {pending['cancel:all'] ? 'Canceling…' : 'Cancel all'}
          </button>
        )}
      </div>
      <ul aria-label="Jobs" className="min-w-0 divide-y divide-port-border rounded border border-port-border">
        {jobs.map((job) => {
          const percent = blenderJobPercent(job);
          const working = job.status === 'running' || job.status === 'encoding';
          return (
            <li key={job.id} className={`min-w-0 space-y-1 px-2 py-1.5 ${selected?.id === job.id ? 'bg-port-accent/10' : ''}`}>
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <span className="min-w-0 break-words text-sm">{blenderJobTitle(job)}</span>
                <Pill size="xs" tone={jobStatusTone(job.status)}>{blenderJobStatusLabel(job)}</Pill>
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 text-port-text-muted">
                  {/* A render counts frames; a cut reports how far its assembly is. */}
                  {job.kind === 'render' && job.total > 0 && Number.isFinite(job.index) && <span>frame {formatCount(job.index)} of {formatCount(job.total)}</span>}
                  {job.kind === 'cut' && working && percent != null && <span>{formatCount(percent)}%</span>}
                  {Number.isFinite(job.secPerFrame) && <span>{job.secPerFrame.toFixed(2)} s/frame</span>}
                  <JobElapsed job={job} />
                </span>
                {isBlenderJobActive(job) && (
                  <button type="button" className={buttonCls} disabled={!!pending[`cancel:${job.id}`]} onClick={() => blender.cancelJob(job.id)}>
                    <Square size={14} aria-hidden="true" /> {pending[`cancel:${job.id}`] ? 'Canceling…' : 'Cancel'}
                  </button>
                )}
                <button type="button" className={buttonCls} aria-pressed={selected?.id === job.id} onClick={() => select(selected?.id === job.id ? null : job.id)}>
                  <ScrollText size={14} aria-hidden="true" /> {selected?.id === job.id ? 'Hide log' : 'View log'}
                </button>
              </div>
              {working && <ProgressBar percent={job.status === 'encoding' ? null : percent} label={`${blenderJobTitle(job)} progress`} />}
              {job.error && <p role="alert" className="break-words text-xs text-port-error">{job.error}<FfmpegSettingsLink error={job.error} /></p>}
              {job.problems?.length > 1 && (
                <ul aria-label={`Problems reported by ${blenderJobTitle(job)}`} className="list-disc space-y-0.5 pl-5 text-xs">
                  {job.problems.map((problem) => <li key={problem} className="break-words">{problem}</li>)}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      {requested && !selected && <p role="status" className="text-xs text-port-warning">That job is no longer in the list. {emptyText ? '' : ' Its log may still be in the workspace under renders/logs.'}</p>}
      {selected && (
        <JobLog key={selected.id} title={blenderJobTitle(selected)} read={selected.logFile ? () => getMusicVideoBlenderLog(projectId, selected.logFile, { silent: true }) : null}
          revision={`${selected.logFile} ${selected.status}`} />
      )}
    </div>
  );
}
