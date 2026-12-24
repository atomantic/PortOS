/**
 * The explicit Real-ESRGAN setup control (#19985), shared by the upscale drawer
 * and the Music Video final-upgrade panel. Pressing it is the only thing that
 * downloads the runtime: it opens the server's install stream (pinned release,
 * SHA-256 check, a per-weight GPU check) and reports progress inline.
 */
import { useEffect, useState } from 'react';
import toast from '../ui/Toast';
import JobProgress from '../ui/JobProgress.jsx';
import { formatBytes } from '../../lib/formatters';
import { useSseProgress } from '../../hooks/useSseProgress';
import { realesrganInstallUrl } from '../../services/apiImageVideo';

export default function RealesrganInstallButton({ installTarget, onInstalled, label = 'Install Real-ESRGAN' }) {
  const [running, setRunning] = useState(false);
  const stream = useSseProgress(running ? realesrganInstallUrl() : null, { enabled: running, method: 'POST', maxFrames: 0 });
  const frame = stream.latest;

  useEffect(() => {
    if (!running || !stream.closed || !frame) return;
    setRunning(false);
    if (frame.type === 'complete') {
      toast.success(frame.message || 'Real-ESRGAN is ready');
      onInstalled?.();
    } else {
      toast.error(frame.message || 'Real-ESRGAN install failed');
    }
  }, [running, stream.closed, frame, onInstalled]);

  if (running) {
    return (
      <JobProgress className="text-gray-400" label={frame?.type === 'progress' ? 'Downloading…' : frame?.message || 'Starting install…'}
        percent={frame?.type === 'progress' && typeof frame.progress === 'number' ? frame.progress * 100 : null} barLabel="Install progress" />
    );
  }
  return (
    <button
      type="button"
      onClick={() => setRunning(true)}
      className="px-2 py-1 rounded border border-port-border text-port-accent hover:text-white hover:border-port-accent/60 min-h-[44px] pointer-fine:sm:min-h-0"
    >
      {label}{installTarget?.sizeBytes ? ` (${formatBytes(installTarget.sizeBytes)})` : ''}
    </button>
  );
}
