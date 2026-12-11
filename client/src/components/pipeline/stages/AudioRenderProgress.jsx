import { useState } from 'react';
import useMediaJobProgress from '../../../hooks/useMediaJobProgress';
import { cancelMediaJob } from '../../../services/apiMediaJobs.js';

export const isAudioRenderActive = (status) => status === 'queued' || status === 'running';

export default function AudioRenderProgress({ job }) {
  const { status, progress, statusMsg, error } = useMediaJobProgress(job?.id, { kind: 'audio' });
  const [canceling, setCanceling] = useState(false);
  const current = status === 'unknown' ? job?.status : status;
  if (current === 'failed') return <p className="text-xs text-port-error">{error || 'Audio render failed'}</p>;
  if (current === 'canceled') return <p className="text-xs text-gray-400">Audio render canceled</p>;
  if (!isAudioRenderActive(current)) return null;

  const cancel = async () => {
    setCanceling(true);
    try {
      await cancelMediaJob(job.id);
    } catch {
      // The API wrapper owns the error toast.
    } finally {
      setCanceling(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
      <span role="status" className="[overflow-wrap:anywhere]">
        {current === 'queued' ? 'Queued' : (statusMsg || 'Rendering audio')}
      </span>
      {current === 'running' && <progress aria-label="Audio render progress" value={progress} max={1} className="w-full max-w-24" />}
      <button
        type="button"
        onClick={cancel}
        disabled={canceling}
        className="px-2 py-1 rounded border border-port-border hover:border-port-accent/50 disabled:opacity-50"
      >
        Cancel
      </button>
    </div>
  );
}
