import { useState } from 'react';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { rebuildSuperCollider } from '../../services/apiSystem.js';

const STATES = { complete: 'done', error: 'error' };

/** The server runs one rebuild at a time, so every frame describes it, whichever page started it. */
export default function SuperColliderRebuildControl() {
  const [status, setStatus] = useState(null);
  useSocketEvent('software:supercollider', (frame) => {
    if (frame?.kind === 'supercollider-rebuild') setStatus({ state: STATES[frame.event] || 'running', message: frame.message });
  });

  const start = async () => {
    setStatus({ state: 'running', message: 'Starting the SuperCollider rebuild…' });
    await rebuildSuperCollider({ silent: true, hostControlOptional: true }).catch((error) => {
      setStatus(error?.code === 'SOFTWARE_JOB_BUSY'
        ? { state: 'running', message: 'SuperCollider is already being rebuilt.' }
        : { state: 'error', message: error?.message || 'SuperCollider rebuild failed.' });
    });
  };

  return (
    <div className="min-w-0 max-w-full space-y-2">
      <button type="button" className="port-btn port-btn-tint rounded px-3 py-2 text-xs" disabled={Boolean(status && status.state !== 'error')} onClick={start}>
        Rebuild SuperCollider
      </button>
      {status && <p role={status.state === 'error' ? 'alert' : 'status'}
        className={`break-words text-xs ${status.state === 'error' ? 'text-port-error' : 'text-port-text-muted'}`}>{status.message}</p>}
    </div>
  );
}
