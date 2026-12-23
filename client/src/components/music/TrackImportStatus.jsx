// What a song-link import is doing now, or why it did not finish.
import { Loader2 } from '../icons';
import { JobStage } from '../ui/JobProgress.jsx';

/**
 * `job` is a `useYoutubeTrackImport` slot. The reason stays on the page until the next import
 * starts; `children` (another way to bring the song in) show below it.
 */
export default function TrackImportStatus({ job, className = 'text-xs', children = null }) {
  if (job.active) {
    return (
      <p className={`flex items-start gap-1.5 text-port-text-muted ${className}`}>
        <Loader2 size={14} className="mt-px shrink-0 animate-spin" aria-hidden="true" />
        <span className="min-w-0">
          <JobStage icon={null} label={`${job.message || (job.percent ? 'Importing the audio' : 'Starting the import')}…`} />
          {!job.message && job.percent > 0 && ` ${job.percent}%`}
        </span>
      </p>
    );
  }
  if (!job.error) return null;
  return (
    <div className={`space-y-1.5 ${className}`}>
      <p role="alert" className="break-words text-port-error">{job.error}</p>
      {children}
    </div>
  );
}
