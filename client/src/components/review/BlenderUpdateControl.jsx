import { useRef, useState } from 'react';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { installManagedBlender } from '../../services/apiSystem.js';

export default function BlenderUpdateControl({ version }) {
  const request = useRef(null);
  const [status, setStatus] = useState(null);
  const setFrame = (frame) => {
    if (frame.event === 'error') {
      request.current = null;
      setStatus({ state: 'error', message: frame.message || 'Blender update failed.' });
    } else {
      setStatus({ state: frame.event === 'complete' ? 'done' : 'running', message: frame.message });
    }
  };

  useSocketEvent('software:blender', (frame) => {
    const pending = request.current;
    if (!pending || frame?.kind !== 'blender-install' || !frame.jobId) return;
    if (frame.jobId === pending.jobId) setFrame(frame);
    // An existing verified download may finish before the HTTP response.
    else if (!pending.jobId && frame.version === version) pending.early.set(frame.jobId, frame);
  });

  const start = async () => {
    if (request.current) return;
    const pending = { jobId: null, early: new Map() };
    request.current = pending;
    setStatus({ state: 'starting', message: 'Starting Blender update…' });
    try {
      const result = await installManagedBlender({ expectedVersion: version, silent: true, hostControlOptional: true });
      if (!result?.started || !result.jobId) throw new Error('PortOS could not confirm that the Blender update started.');
      pending.jobId = result.jobId;
      const early = pending.early.get(result.jobId);
      pending.early.clear();
      if (early) setFrame(early);
      else setStatus({ state: 'running', message: 'Updating Blender. You can follow the job in Software settings.' });
    } catch (error) {
      request.current = null;
      setStatus({ state: 'error', message: error?.message || 'Blender update failed.' });
    }
  };

  return (
    <div className="space-y-2">
      <button type="button" className="port-btn port-btn-primary" disabled={Boolean(status && status.state !== 'error')} onClick={start}>
        Update Blender to {version}
      </button>
      {status && <p role={status.state === 'error' ? 'alert' : 'status'}
        className={status.state === 'error' ? 'text-sm text-port-error' : 'text-sm text-gray-300'}>{status.message}</p>}
    </div>
  );
}
