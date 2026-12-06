import { useState } from 'react';
import { connectEidoverseResident } from '../../services/apiSystem.js';
import { AlertTriangle } from '../icons';
import QueueInvestigationButton from '../ui/QueueInvestigationButton.jsx';

const remedies = {
  EIDOVERSE_WORLD_ENROLLMENT_REQUIRED: {
    summary: 'PortOS needs its own Eidoverse sign-in. Your browser sign-in and world are separate.',
    detail: 'Connect a resident to this world only. PortOS stores the credential on this instance and never changes world roles. Don’t paste credentials into PortOS or agent chat.',
  },
  EIDOVERSE_WORLD_GRANT_REQUIRED: {
    summary: 'PortOS can sign in, but the resident needs access to this world.',
    detail: 'The world owner must grant the enrolled resident a role. This does not change your sign-in or give the resident ownership.',
  },
  EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED: {
    summary: 'The resident can connect, but can’t refresh this world.',
    detail: 'Refresh World updates world-wide appearance. Eidoverse requires the world owner to explicitly grant Owner to the resident. Leave this off if you only want the resident to participate.',
  },
};

export default function EidoverseProjectionNotice({ error, solo, appId, world, onRetry }) {
  const [connecting, setConnecting] = useState(false);
  const [connection, setConnection] = useState(null);
  const [connectError, setConnectError] = useState('');
  const canConnect = error.code === 'EIDOVERSE_WORLD_ENROLLMENT_REQUIRED' && world && appId;
  const connect = async () => {
    setConnecting(true);
    setConnectError('');
    try {
      setConnection(await connectEidoverseResident(world, { silent: true }));
    } catch (reason) {
      setConnectError(reason?.message || 'Resident setup could not finish. Try again.');
    } finally {
      setConnecting(false);
    }
  };
  const remedy = remedies[error.code];
  const task = remedy && appId ? {
    app: appId,
    label: 'Resolve with agent',
    description: `Diagnose Eidoverse resident setup (${error.code})`,
    prompt: 'Use read-only checks on this PortOS instance and its registered Eidoverse runtime. Determine whether the runtime is local and managed, whether a dedicated PortOS resident is already enrolled without reading or printing any token, and whether the current world needs a separate role grant. Report the smallest safe next step. Do not generate, read, transmit, or change credentials; do not change settings, grants, world data, or service state.',
  } : null;
  return (
    <div className={`port-media-overlay-strong pointer-events-auto absolute inset-x-3 z-10 mx-auto flex max-w-2xl items-start gap-3 rounded-xl border border-port-error/50 p-3 text-sm text-port-error shadow-xl ${solo ? 'bottom-3' : 'top-3'}`} role="status">
      <AlertTriangle className="mt-0.5 shrink-0" size={17} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p><strong>World projection unavailable.</strong> {remedy?.summary || error.message}</p>
        {remedy && (
          <details className="mt-2" open={canConnect ? true : undefined}>
            <summary className="cursor-pointer font-medium">How to connect PortOS</summary>
            <p className="mt-2">{remedy.detail}</p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {canConnect && !connection && (
                <button type="button" className="min-h-[44px] rounded-lg border border-current px-3 text-xs hover:underline" onClick={connect} disabled={connecting}>
                  {connecting ? 'Connecting resident…' : 'Connect resident'}
                </button>
              )}
              {connection && (
                <div role="status">
                  <p>{connection.name} is enrolled for {connection.world}. No roles changed.</p>
                  <p>In Eidoverse, open <strong>World Settings → Who may come in</strong> and search by resident ID <code className="break-all select-all">{connection.actor}</code>. Choose a role to enable PortOS presence. Projection requires a separate Owner grant.</p>
                </div>
              )}
              {connectError && <p role="alert">{connectError}</p>}
              {task && <QueueInvestigationButton task={task} />}
              <button type="button" className="min-h-[36px] rounded-lg border border-current px-2 text-xs" onClick={onRetry}>Retry projection</button>
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
