// What a song-link import is doing now, or why it did not finish.
import { JobStage } from '../ui/JobProgress.jsx';
import OpenTabLink from '../browser/OpenTabLink';

/**
 * `job` is a `useYoutubeTrackImport` slot. The reason stays on the page until the next import
 * starts; `children` (another way to bring the song in) show below it.
 */
export default function TrackImportStatus({ job, className = 'text-xs', children = null }) {
  if (job.active) {
    return (
      <p className={`flex items-start gap-1.5 text-port-text-muted ${className}`}>
        <JobStage iconSize={14} className="min-w-0 gap-1.5" label={`${job.message || (job.percent ? 'Importing the audio' : 'Starting the import')}…`} />
        {!job.message && job.percent > 0 && <span>{job.percent}%</span>}
      </p>
    );
  }
  if (!job.error) return null;
  return (
    <div className={`space-y-1.5 ${className}`}>
      <p role="alert" className="break-words text-port-error">{job.error} <OpenTabLink path={job.livePath} /></p>
      {children}
    </div>
  );
}
