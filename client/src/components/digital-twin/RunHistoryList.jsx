import { useCallback, useEffect, useId, useRef } from 'react';
import { ChevronDown, ChevronRight } from '../icons';
import ListLoadError from '../ui/ListLoadError';
import PersonaBadge from './PersonaBadge';
import { RUN_PARAM, scoreToColor } from './constants';
import useListResource from '../../hooks/useListResource';
import { getDigitalTwinRunDetails } from '../../services/apiDigitalTwin.js';
import { useSearchParams } from '../../lib/router/index.js';
import { timeAgo } from '../../lib/formatters';
import { modelOrProviderDefault } from '../../lib/providers/providerModels.js';

function RunDetails({ id, runId, statusMap }) {
  const fetchTests = useCallback(async () => (await getDigitalTwinRunDetails(runId, { silent: true })).tests ?? [], [runId]);
  const { items: tests, state, error, retry } = useListResource(fetchTests);
  return (
    <div id={id} className="px-3 pb-3 text-sm wrap-anywhere">
      {state === 'loading' && <p role="status" className="text-port-text-muted">Loading the results…</p>}
      {state === 'error' && <ListLoadError what="the results of this run" error={error} onRetry={retry} />}
      {state === 'ready' && tests.length === 0 && (
        <p className="text-port-text-muted">
          No details were kept for this run. PortOS keeps them for the newest 10 runs of each suite, on the machine that ran them.
        </p>
      )}
      {tests.length > 0 && (
        <ul className="space-y-2">
          {tests.map(({ testId, testName, result, reasoning }) => (
            <li key={testId}>
              <p className="text-port-text">
                {testId}. {testName}{' — '}
                <span className={statusMap[result]?.color?.split(' ')[1]}>{statusMap[result]?.label || result}</span>
              </p>
              {reasoning && <p className="text-xs text-port-text-muted">{reasoning}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The recent runs of one evaluation suite. A row opens what each test got; the URL names the open run. */
export default function RunHistoryList({ history, countField, statusMap }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const openRunId = searchParams.get(RUN_PARAM);
  const linkedRunId = useRef(openRunId);
  const linkedRow = useRef(null);
  const idPrefix = useId();

  // A link to a run lands above the lists of runs, so bring its row into view once.
  useEffect(() => { linkedRow.current?.scrollIntoView?.({ block: 'center' }); }, []);

  const toggle = (runId) => setSearchParams((params) => {
    if (runId === openRunId) params.delete(RUN_PARAM);
    else params.set(RUN_PARAM, runId);
    return params;
  }, { replace: true });

  return (
    <div className="space-y-2">
      {history.map((run) => {
        const open = run.runId === openRunId;
        const detailsId = `${idPrefix}-${run.runId}`;
        return (
          <div key={run.runId} ref={run.runId === linkedRunId.current ? linkedRow : undefined} className="rounded bg-port-bg">
            <button
              type="button"
              onClick={() => toggle(run.runId)}
              aria-expanded={open}
              aria-controls={open ? detailsId : undefined}
              className="w-full min-h-11 flex items-center gap-3 p-3 text-left"
            >
              {open ? <ChevronDown size={14} className="shrink-0" aria-hidden="true" /> : <ChevronRight size={14} className="shrink-0" aria-hidden="true" />}
              <span className={`text-xl font-bold ${scoreToColor(run.score)}`}>{Math.round(run.score * 100)}%</span>
              <span className="min-w-0">
                <span className="text-sm text-port-text flex flex-wrap items-center gap-2">
                  {modelOrProviderDefault(run.model)}
                  <PersonaBadge name={run.personaName} />
                </span>
                <span className="block text-xs text-port-text-muted">
                  {run[countField]}/{run.total} {countField}{run.notScored > 0 && ` • ${run.notScored} not scored`} • {timeAgo(run.timestamp)}
                </span>
              </span>
            </button>
            {open && <RunDetails id={detailsId} runId={run.runId} statusMap={statusMap} />}
          </div>
        );
      })}
    </div>
  );
}
