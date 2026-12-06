import { AlertTriangle } from '../icons';
import QueueInvestigationButton from '../ui/QueueInvestigationButton.jsx';

const remedies = {
  EIDOVERSE_WORLD_ENROLLMENT_REQUIRED: {
    summary: 'PortOS needs its own Eidoverse sign-in. Your browser sign-in and world are separate.',
    detail: 'Updating the app won’t create this identity. The local Eidoverse operator needs to enroll a dedicated resident and connect it to PortOS. Don’t paste a credential here or into an agent chat.',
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

export default function EidoverseProjectionNotice({ error, solo, appId, onRetry }) {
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
          <details className="mt-2">
            <summary className="cursor-pointer font-medium">How to connect PortOS</summary>
            <p className="mt-2">{remedy.detail}</p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {task && <QueueInvestigationButton task={task} />}
              <button type="button" className="min-h-[36px] rounded-lg border border-current px-2 text-xs" onClick={onRetry}>Retry projection</button>
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
