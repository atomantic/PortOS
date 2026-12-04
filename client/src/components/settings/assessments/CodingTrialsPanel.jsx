import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { cancelCodingTrials, getCodingTrials, startCodingTrials } from '../../../services/apiLocalLlm.js';
import { subscribeSocketEvent, subscribeSocketReconcile } from '../../../hooks/useSocketEvent';
import { formatCount, formatDateTime, formatDurationMs } from '../../../utils/formatters';
import BrailleSpinner from '../../BrailleSpinner';
import ListLoadError from '../../ui/ListLoadError';

const event = 'localLlm:coding-trials:changed';
const buttonClass = 'min-h-11 rounded border border-port-border px-3 py-2 text-sm hover:border-port-accent disabled:opacity-50';
const running = (run) => run?.status === 'running' || run?.status === 'cancelling';
const verdicts = {
  pass: 'Pass', wrong_patch: 'Checks failed', no_edit: 'No source edit', tampered_tests: 'Test inputs changed',
  timeout: 'Timed out', harness_error: 'Harness or verifier error',
};

const candidateDetails = ({ runtime, harness, effort }) =>
  `${runtime} · ${harness === 'claude' ? 'Claude Code' : 'OpenCode'} · ${effort ?? 'default'} effort`;

function CandidateName({ candidate }) {
  return (
    <>
      <span className="block font-medium break-words text-gray-200">{candidate.model}</span>
      <span className="block text-xs text-gray-400">{candidateDetails(candidate)}</span>
    </>
  );
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * One row per fixture across repeated passes: how many attempts passed, the median attempt time
 * and each attempt's verdict in pass order. A run from before passes existed has one attempt each.
 */
export function groupTrialAttempts(attempts) {
  const byFixture = new Map();
  for (const attempt of attempts) {
    if (!byFixture.has(attempt.id)) byFixture.set(attempt.id, { id: attempt.id, label: attempt.label, attempts: [] });
    byFixture.get(attempt.id).attempts.push(attempt);
  }
  return [...byFixture.values()].map((row) => ({
    ...row,
    passed: row.attempts.filter((attempt) => attempt.verdict === 'pass').length,
    medianMs: median(row.attempts.map((attempt) => attempt.elapsedMs)),
  }));
}

function FixtureResults({ fixtures }) {
  return (
    <ul className="space-y-1 text-xs text-gray-400">
      {fixtures.map((fixture) => (
        <li key={`${fixture.id}-${fixture.pass ?? 1}`}>
          <span className={fixture.verdict === 'pass' ? 'text-green-400' : 'text-gray-300'}>{fixture.label} · {verdicts[fixture.verdict]}</span>
          <span> · {formatDurationMs(fixture.elapsedMs)} · Warm/cold {fixture.warmStatus}</span>
        </li>
      ))}
    </ul>
  );
}

function RepeatedFixtureResults({ fixtures }) {
  return (
    <ul className="space-y-1 text-xs text-gray-400">
      {groupTrialAttempts(fixtures).map((row) => (
        <li key={row.id}>
          <span className={row.passed === row.attempts.length ? 'text-green-400' : row.passed ? 'text-amber-300' : 'text-gray-300'}>
            {row.label} · {formatCount(row.passed)}/{formatCount(row.attempts.length)} passed
          </span>
          <span> · median {formatDurationMs(row.medianMs)}</span>
          <span className="block text-gray-500">{row.attempts.map((attempt) => verdicts[attempt.verdict]).join(' · ')}</span>
        </li>
      ))}
    </ul>
  );
}

function RunComparison({ run }) {
  const passes = run.passes ?? 1;
  return (
    <article className="@container rounded-xl border border-port-border bg-port-card p-4 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="font-medium text-gray-200">{formatDateTime(run.startedAt)}</h3>
        <p className="text-xs text-gray-400">
          Suite {run.suiteVersion} · {passes > 1 ? `${formatCount(passes)} passes · ` : ''}{formatDurationMs(run.timeoutMs)} budget per fixture · {run.status}
        </p>
      </div>
      {run.error && <p role="status" className="text-sm text-amber-300">{run.error}</p>}
      <div className="grid grid-cols-1 gap-3 @lg:grid-cols-2 @4xl:grid-cols-3">
        {run.candidates.map((candidate) => (
          <div key={candidate.id} className="min-w-0 space-y-2 rounded-lg border border-port-border p-3">
            <CandidateName candidate={candidate} />
            <p className="text-sm text-gray-300 tabular-nums">
              <span className="text-lg font-semibold text-white">{formatCount(candidate.passed)} / {formatCount(candidate.total)} passed</span>
              {passes > 1 && candidate.total > 0 && <span> ({Math.round((candidate.passed / candidate.total) * 100)}%)</span>}
              {' · '}{formatDurationMs(candidate.elapsedMs)}
            </p>
            {passes > 1 ? <RepeatedFixtureResults fixtures={candidate.fixtures} /> : <FixtureResults fixtures={candidate.fixtures} />}
          </div>
        ))}
      </div>
    </article>
  );
}

export default function CodingTrialsPanel({ disabled }) {
  const [report, setReport] = useState(null);
  const [active, setActive] = useState(null);
  const [selection, setSelection] = useState([]);
  const [passes, setPasses] = useState(1);
  const [loadError, setLoadError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [pending, setPending] = useState(false);
  const requestId = useRef(0);
  const progressId = useRef(0);

  const load = useCallback(async () => {
    const id = ++requestId.current;
    const progress = progressId.current;
    try {
      const next = await getCodingTrials({ silent: true });
      if (id !== requestId.current) return;
      setReport(next);
      if (progress === progressId.current) {
        setActive((previous) => {
          if (next.active) return next.active;
          const unsaved = previous?.errorCode === 'CODING_TRIAL_SAVE_FAILED' && !next.runs.some((run) => run.id === previous.id);
          return unsaved ? previous : null;
        });
      }
      setLoadError(null);
    } catch (error) {
      if (id === requestId.current) setLoadError(error);
    }
  }, []);

  useEffect(() => {
    const update = (run) => {
      progressId.current += 1;
      setActive(run);
      if (!running(run)) void load();
    };
    const stopEvent = subscribeSocketEvent(event, update);
    const stopReconcile = subscribeSocketReconcile(load);
    void load();
    return () => {
      requestId.current += 1;
      stopEvent();
      stopReconcile();
    };
  }, [load]);

  const selected = selection.filter((id) => report?.candidates.some((candidate) => candidate.id === id));
  const busy = pending || running(active);

  const changeRun = async (action) => {
    setPending(true);
    setActionError(null);
    const progress = progressId.current;
    try {
      const run = await action();
      if (progress === progressId.current) setActive(run);
    } catch (error) {
      setActionError(error);
    } finally {
      setPending(false);
    }
  };

  if (!report) return loadError
    ? <ListLoadError what="coding trials" error={loadError} onRetry={load} />
    : <BrailleSpinner text="Loading coding trials" />;

  const current = active?.candidates.find((candidate) => candidate.id === active.current?.candidateId);
  const fixture = report.fixtures.find((item) => item.id === active?.current?.fixtureId);
  const history = report.runs.filter((run) => run.id !== active?.id);

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-port-border bg-port-card p-4 space-y-3" aria-label="Start a coding trial">
        <h2 className="font-semibold text-gray-200">Compare local coding presets</h2>
        <p className="text-sm text-gray-400">
          Choose at least two presets. Each gets the same {formatCount(report.fixtures.length)} fixtures and {formatDurationMs(report.timeoutMs)} per fixture. Runs execute in selection order, with patches scored in Docker. An agent that passes once can fail the next time, so more passes give a pass rate instead of a single result; each pass reruns every fixture.
        </p>
        {report.unavailable && <p className="text-sm text-amber-300">{report.unavailable}</p>}
        {report.candidates.length < 2 && (
          <p className="text-sm text-amber-300">Enable at least two loopback coding presets under <Link className="underline" to="/ai/presets">Providers</Link>, then <button className={buttonClass} onClick={load}>Reload presets</button>.</p>
        )}
        <fieldset disabled={busy || disabled || Boolean(report.unavailable)} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <legend className="sr-only">Local presets</legend>
          {report.candidates.map((candidate) => (
            <label key={candidate.id} htmlFor={`coding-trial-${candidate.id}`} className="flex min-h-11 items-center gap-3 rounded border border-port-border px-3 py-2 text-sm">
              <input
                type="checkbox"
                id={`coding-trial-${candidate.id}`}
                aria-label={`${candidate.model} · ${candidateDetails(candidate)}`}
                checked={selected.includes(candidate.id)}
                onChange={(e) => setSelection((ids) => e.target.checked ? [...ids, candidate.id] : ids.filter((id) => id !== candidate.id))}
              />
              <span className="min-w-0"><CandidateName candidate={candidate} /></span>
            </label>
          ))}
        </fieldset>
        <details className="text-sm text-gray-400">
          <summary className="cursor-pointer">Suite {report.suiteVersion} fixture prompts</summary>
          {report.fixtures.map((item) => <p key={item.id} className="mt-2">{item.label} · {item.prompt}</p>)}
        </details>
        <div className="flex flex-wrap items-center gap-3">
          {(report.passOptions?.length ?? 0) > 1 && (
            <label className="flex items-center gap-2 text-sm text-gray-400">
              Passes
              <select value={passes} disabled={busy || disabled} onChange={(e) => setPasses(Number(e.target.value))}
                className="min-h-11 rounded border border-port-border bg-port-bg px-2 py-2 text-sm text-gray-200">
                {report.passOptions.map((n) => (
                  <option key={n} value={n}>{n} · {formatCount(n * report.fixtures.length)} attempts per preset</option>
                ))}
              </select>
            </label>
          )}
          <button className={buttonClass} disabled={busy || disabled || selected.length < 2 || Boolean(report.unavailable)}
            onClick={() => changeRun(() => startCodingTrials(selected, { silent: true }, report.passOptions?.includes(passes) ? passes : 1))}>Run coding trials</button>
          {running(active) && (
            <button className={buttonClass} disabled={pending || active.status === 'cancelling'}
              onClick={() => changeRun(() => cancelCodingTrials(active.id, { silent: true }))}>Cancel run</button>
          )}
          {running(active) && <p role="status" className="text-sm text-gray-300">{active.status === 'cancelling' ? 'Cancelling…' : current && fixture ? `${current.model} · ${fixture.label}${(active.passes ?? 1) > 1 ? ` · pass ${active.current.pass}/${active.passes}` : ''} · ${active.current.phase === 'verifying' ? 'Verifying patch' : 'Running harness'}` : 'Preparing fixtures…'}</p>}
        </div>
        {actionError && <p role="alert" className="text-sm text-amber-300">{actionError.message} {actionError.code === 'CONTAINMENT_UNAVAILABLE' && <Link className="underline" to="/settings/features">Docker containment settings</Link>}</p>}
        {loadError && <ListLoadError what="coding trials" error={loadError} onRetry={load} />}
      </section>
      {active && <RunComparison run={active} />}
      {history.length > 0 && <h2 className="font-semibold text-gray-200">Saved comparisons</h2>}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {history.map((run) => <RunComparison key={run.id} run={run} />)}
      </div>
    </div>
  );
}
