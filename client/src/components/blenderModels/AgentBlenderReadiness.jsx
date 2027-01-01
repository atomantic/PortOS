import { Loader2 } from '../icons';
import useAsyncAction from '../../hooks/useAsyncAction';
import { useSocketResource } from '../../hooks/useSocketResource';
import { checkAgentBlender, getAgentBlender } from '../../services/apiCodeAnimation.js';

// Nothing on the server announces this: it changes when a check runs, and a check made here answers in its own response.
const EVENTS = [];
const TONES = { ready: 'text-port-text-muted', incompatible: 'text-port-warning', unavailable: 'text-port-warning', unverified: 'text-port-text-muted' };

/** What PortOS found when it started Blender the way an agent would: one line, and what it means for the work when it is not ready. */
function BlenderReadinessNote({ readiness }) {
  return (
    <div className={`min-w-0 space-y-0.5 break-words text-xs ${TONES[readiness.status] ?? TONES.unverified}`}>
      <p>{readiness.summary}</p>
      {readiness.status !== 'ready' && <p>The agent can still work on the GLB. It is told which Blender checks are unavailable and why.</p>}
    </div>
  );
}

/** Blender readiness for the agent a 3D job is about to use, with a check on request. Information only: it never holds the job back. */
export default function AgentBlenderReadiness({ provider, disabled = false }) {
  const { data, loading, error, updateData } = useSocketResource(
    ({ signal }) => getAgentBlender(provider, { signal, silent: true }),
    { events: EVENTS, resourceKey: provider ?? '' },
  );
  const [check, checking] = useAsyncAction(async () => {
    const result = await checkAgentBlender(provider, { silent: true });
    updateData(result);
  }, { errorMessage: 'Blender could not be checked' });
  const readiness = data?.readiness;
  return (
    <div role="group" aria-label="Blender for this agent" className="flex min-w-0 flex-wrap items-start gap-2">
      <div className="min-w-0 flex-1 basis-64" aria-live="polite">
        {readiness ? <BlenderReadinessNote readiness={readiness} /> : (
          <p className="text-xs text-port-text-muted">
            {loading ? 'Reading Blender state…' : error ? 'Blender state for this agent could not be read. The job checks again when it starts.'
              : 'Blender has not been checked for this agent. The job checks it when it starts.'}
          </p>
        )}
      </div>
      <button type="button" className="port-btn port-btn-secondary text-xs" disabled={disabled || checking} onClick={check}>
        {checking && <Loader2 size={13} aria-hidden="true" className="animate-spin" />}{readiness ? 'Check Blender again' : 'Check Blender'}
      </button>
    </div>
  );
}
