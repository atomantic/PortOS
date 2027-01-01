// Explicit on-demand Zonos model setup in the Voice Studio generator.
import { useState } from 'react';
import JobProgress from '../../ui/JobProgress';
import useAsyncAction from '../../../hooks/useAsyncAction';
import { manageZonos } from '../../../services/apiVoice';

export default function ZonosSetup({ size, status }) {
  const [confirm, setConfirm] = useState(false);
  const [change, saving] = useAsyncAction(async action => {
    await manageZonos({ size, action }, { silent: true });
    setConfirm(false);
  });
  if (!status) return <p role="status">Checking Zonos setup…</p>;
  if (!status.supported) return <p role="status">Local Zonos requires Apple Silicon.</p>;
  const selected = status.size === size;
  const ready = status[size];
  return <div className="space-y-1 text-xs">
    <p>{size === 'mini' ? 'Mini · 1.4 GB · Streaming voices for Voice Call.' : 'Small · 40 GB · Allow 64 GB memory. Busy machines can take several minutes per line. Use [pause:0.5] or [sighs] in the spoken line.'}</p>
    {status.busy ? <JobProgress label={status.detail} cancelLabel="Cancel setup" cancelClassName="port-studio-btn"
      cancelDisabled={saving} onCancel={selected ? () => change('cancel') : undefined} />
      : <div className="flex flex-wrap items-center gap-1">
        {ready && <strong>Ready</strong>}
        <button type="button" className="port-studio-btn" disabled={saving} onClick={() => change('install')}>{ready ? 'Repair' : 'Install'} Zonos {size === 'mini' ? 'Mini' : 'Small'}</button>
        {status.removable?.includes(size) && <button type="button" className="port-studio-btn" disabled={saving} onClick={() => confirm ? change('remove') : setConfirm(true)}>{confirm ? 'Confirm removal' : 'Remove model'}</button>}
        {confirm && <button type="button" className="port-studio-btn" onClick={() => setConfirm(false)}>Keep model</button>}
      </div>}
    {selected && status.state === 'failed' && <p role="alert">Setup failed during {status.detail}. Check memory, disk space and connection, then retry.</p>}
  </div>;
}
