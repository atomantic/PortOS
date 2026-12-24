import { useCallback, useEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted.js';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import BrailleSpinner from '../BrailleSpinner';
import { riggingReasonLabel } from '../../lib/riggingReasons.js';
import { appendSoftwareJobLine, mergeSoftwareJobLines } from '../../lib/softwareJobLines.js';
import { getRiggingReadiness, installRiggingRuntime } from '../../services/apiRigging.js';

const BUTTON = 'inline-flex items-center justify-center min-h-[44px] px-3 text-sm bg-port-border hover:bg-port-border/70 disabled:opacity-50 text-white rounded transition-colors';
const TERMINAL = new Set(['complete', 'error']);

// The rigging runtime's status inside the rigging row of Settings > Features. It
// fetches `GET /api/rigging/readiness` from HERE rather than riding the shared feature
// list, because the probe imports Blender's Python module — the feature list is read on
// every page load by the sidebar and the ⌘K palette.
//
// PortOS installs and removes the runtime itself: the feature toggle starts the job
// (server/routes/settings.js), and this card streams its output. Install is offered here
// only as the retry for an enabled feature whose runtime is still missing.
export function RiggingRuntimeCard({ enabled = false }) {
  const [readiness, setReadiness] = useState(null);
  const [error, setError] = useState(null);
  const [checking, setChecking] = useState(false);
  const [lines, setLines] = useState([]);
  const [starting, setStarting] = useState(false);

  const mounted = useMounted();
  const requestId = useRef(0);

  const load = useCallback(async ({ refresh = false } = {}) => {
    const id = ++requestId.current;
    setChecking(true);
    // Silent: an unreadable probe is reported inline on the card, not as a toast —
    // this tab renders on every Settings visit and a toast would fire unprompted.
    const result = await getRiggingReadiness({ refresh, silent: true }).catch((err) => err);
    if (!mounted.current || id !== requestId.current) return;
    if (result instanceof Error) setError(result);
    else {
      setError(null);
      setReadiness(result);
      setLines((live) => mergeSoftwareJobLines((result.job ?? result.lastJob)?.lines ?? [], live));
    }
    setChecking(false);
  }, [mounted]);

  // Turning the feature on starts the install job before the toggle answers, so a
  // reload on `enabled` picks the job up at once.
  useEffect(() => { load(); }, [load, enabled]);

  useSocketEvent('software:rigging', (frame) => {
    setLines((current) => appendSoftwareJobLine(current, frame));
    if (TERMINAL.has(frame?.event)) load({ refresh: true });
    else setReadiness((current) => (current && !current.job ? { ...current, job: { id: frame.jobId } } : current));
  }, { reconcile: () => load() });

  const handleInstall = async () => {
    setStarting(true);
    // Not silent: a refusal (another job running) toasts, and the reload shows the state.
    await installRiggingRuntime().catch(() => null);
    if (!mounted.current) return;
    setStarting(false);
    load();
  };

  if (error) {
    return (
      <div className="mt-3 text-xs text-port-error">
        <p>{error.message || 'Could not read the rigging runtime status'}</p>
        <button type="button" onClick={() => load({ refresh: true })} className={`${BUTTON} mt-2`}>
          Retry
        </button>
      </div>
    );
  }

  if (!readiness) return <div className="mt-3"><BrailleSpinner text="Checking the rigging runtime" /></div>;

  const running = Boolean(readiness.job);
  const lastError = !running && readiness.lastJob?.lines?.at(-1)?.event === 'error' ? readiness.lastJob.lines.at(-1).message : null;
  const offerInstall = enabled && !running && readiness.canInstall;

  return (
    <div className="mt-3 space-y-2 text-xs text-gray-400">
      {running ? (
        <BrailleSpinner text="Working on the rigging runtime" />
      ) : (
        <p className={readiness.ready ? 'text-port-success' : 'text-port-warning'}>
          {readiness.ready ? 'Runtime installed' : riggingReasonLabel(readiness.reason)}
        </p>
      )}
      {!running && <p>{readiness.detail}</p>}
      {lastError && <p role="alert" className="text-port-error">{lastError}</p>}
      {enabled && readiness.blockedReason && <p className="text-port-warning">{readiness.blockedReason}</p>}
      {lines.length > 0 && (running || lastError) && (
        <pre className="w-full overflow-x-auto whitespace-pre-wrap break-all bg-port-bg border border-port-border rounded-lg px-3 py-2 text-gray-300">
          {lines.map((line) => line.message).join('\n')}
        </pre>
      )}
      {readiness.ready && (
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1">
          <div className="min-w-0">
            <dt className="text-gray-500">Interpreter</dt>
            <dd className="break-all text-gray-300">{readiness.interpreter}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-gray-500">{readiness.module} version</dt>
            <dd className="break-all text-gray-300">
              {readiness.moduleVersion || `Not reported (pinned to ${readiness.modulePin})`}
            </dd>
          </div>
        </dl>
      )}
      <div className="flex flex-wrap gap-2">
        {offerInstall && (
          <button type="button" onClick={handleInstall} disabled={starting} className="port-btn port-btn-primary min-h-[44px]">
            {starting ? 'Starting…' : lastError ? 'Retry install' : 'Install runtime'}
          </button>
        )}
        {!running && (
          <button type="button" onClick={() => load({ refresh: true })} disabled={checking} className={BUTTON}>
            {checking ? 'Rechecking…' : 'Recheck runtime'}
          </button>
        )}
      </div>
    </div>
  );
}

export default RiggingRuntimeCard;
