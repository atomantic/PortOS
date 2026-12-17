import { useState } from 'react';
import { Square } from '../icons';
import useMounted from '../../hooks/useMounted';
import toast from '../ui/Toast';

// Stop for a long local render or provider run. The run settles server-side after the
// request returns and the record's own change event removes this button, so it stays
// "Stopping…" until then and only a refused request re-enables it.
export default function StopRunButton({ onStop, className = '' }) {
  const mountedRef = useMounted();
  const [stopping, setStopping] = useState(false);

  const handleStop = async () => {
    setStopping(true);
    const stopped = await onStop().then(() => true).catch((error) => {
      toast.error(error?.message || 'Could not stop the run');
      return false;
    });
    if (!stopped && mountedRef.current) setStopping(false);
  };

  return (
    <button
      type="button"
      onClick={handleStop}
      disabled={stopping}
      className={`inline-flex items-center gap-1.5 rounded-md border border-port-border px-3 py-1.5 text-xs text-gray-300 hover:border-port-error hover:text-white disabled:cursor-not-allowed disabled:opacity-60 ${className}`}
    >
      <Square className="h-3.5 w-3.5" aria-hidden="true" /> {stopping ? 'Stopping…' : 'Stop'}
    </button>
  );
}
