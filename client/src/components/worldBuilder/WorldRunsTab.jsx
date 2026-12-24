import { useState } from 'react';
import { Square } from '../icons';
import { Link } from '../../lib/router/index.js';
import RoleProblem from './RoleProblem';
import WorldAgentPicker from './WorldAgentPicker';
import useAsyncAction from '../../hooks/useAsyncAction';
import { formatDateTime, plural } from '../../lib/formatters';
import { SCENE_RUN_KINDS, actionList, agentBody, agentText, blankAgentLabel, runJob, runRoleProblem, worldProjectPath } from '../../lib/worldBuilder.js';
import { cancelWorldRun, composeWorldRun, followUpWorldRun, startWorldRun } from '../../services/apiWorldBuilder.js';
import { sampleText } from './reviewSample.js';

const SEVERITY_TONE = { blocker: 'text-port-error', major: 'text-port-warning', minor: 'text-port-text-muted' };
const STATUS_TONE = { running: 'text-port-accent', complete: 'text-port-success', failed: 'text-port-error', canceled: 'text-port-text-muted', queued: 'text-port-text-muted' };

// What failed, in the check's own words.
const problems = (findings) => findings.map((f) => f.message || f.code).join(' ');

/** A scene run's tries, each followed by the check of the pictures it led to: `{ number, attempt }` or `{ number, review }`. */
const triesAndChecks = ({ attempts, reviews }) => (attempts || []).flatMap((attempt, i, all) => {
  // Only a round's last try was saved and pictured.
  const review = all[i + 1]?.round !== attempt.round && reviews?.find((r) => r.round === attempt.round);
  return [{ number: i + 1, attempt }, ...(review ? [{ number: i + 1, review }] : [])];
});

function RunCard({ run, name, who, busy, improveProblem, reviewProblem, onStop, onImprove, onReviewAgain }) {
  const canImprove = run.kind === 'review' && run.status === 'complete' && run.findings?.length > 0;
  const canReview = run.status !== 'running' && run.status !== 'queued' && Boolean(run.target);
  const sceneRun = SCENE_RUN_KINDS.has(run.kind);
  const steps = sceneRun ? triesAndChecks(run) : [];
  return (
    <li className="min-w-0 break-words rounded border border-port-border p-3 space-y-2">
      <div className="space-y-1">
        <p className="text-sm text-port-text">
          {runJob(run)} · {name}
          <span className={`ml-2 text-xs ${STATUS_TONE[run.status] || ''}`}>{run.status === 'running' ? 'in progress' : run.status}{run.verdict ? ` (${run.verdict === 'pass' ? 'passes' : 'needs work'})` : ''}</span>
        </p>
        <p className="text-xs text-port-text-muted">{[run.agent && who(run.agent), run.reviewer && `checked by ${who(run.reviewer)}`, run.startedAt && formatDateTime(run.startedAt)].filter(Boolean).join(' · ')}</p>
      </div>
      {run.brief && <p className="text-xs text-port-text-muted">Request: {run.brief}</p>}
      {run.error && <p role="status" className="text-xs text-port-error">{run.error}</p>}
      {steps.length > 0 && (
        <ol className="space-y-1 text-xs" aria-label="Tries and checks">{steps.map(({ number, attempt: a, review: r }) => (a
          ? <li key={`try-${number}`}>Try {number}: {a.saved ? 'saved.' : `not saved. ${a.changed ? 'The scene changed meanwhile.' : problems(a.findings)}`}{a.notes ? ` ${a.notes}` : ''}</li>
          : (
            <li key={`check-${number}`}>Check of try {number}{sampleText(r)}: {r.findings.length ? 'has suggestions' : 'found nothing to fix'}
              {r.findings.length > 0 && (
                <ul className="ml-4 space-y-0.5">{r.findings.map((f, j) => (
                  <li key={`${number}-${j}`}><span className={`font-medium ${SEVERITY_TONE[f.severity]}`}>{f.severity}</span> · {f.target}: {f.summary}</li>
                ))}</ul>
              )}</li>
          )))}</ol>
      )}
      {!sceneRun && Array.isArray(run.attempts) && run.attempts.length > 0 && (
        <ul className="space-y-1 text-xs" aria-label="Builds">{run.attempts.map((a, i) => (
          <li key={a.buildId}>Build {i + 1}: {a.publishable ? 'no errors' : a.status === 'complete' ? plural(a.findings.filter((f) => f.severity === 'error').length, 'error') : a.status}
            {a.findings.length > 0 && ` (${a.findings.map((f) => f.code).join(', ')})`}{a.error ? `. ${a.error}` : ''}
            {a.review?.verdict && `. Review: ${a.review.verdict === 'pass' ? 'passed' : 'usable, with suggestions'}`}
            {a.review?.findings?.length > 0 && (
              <ul className="ml-4 space-y-0.5">{a.review.findings.map((f, j) => (
                <li key={`${a.buildId}-${j}`}><span className={`font-medium ${SEVERITY_TONE[f.severity]}`}>{f.severity}</span> · {f.target}: {f.summary}</li>
              ))}</ul>
            )}
            {a.review?.note && `. ${a.review.note}`}</li>
        ))}</ul>
      )}
      {run.notes && <p className="text-xs text-port-text-muted">Notes: {run.notes}</p>}
      {Array.isArray(run.rigActions) && run.rigActions.length > 0 && <p className="text-xs text-port-text">It can {actionList(run.rigActions)}.</p>}
      {run.blenderModelId && (
        <Link to={`/3d/blender/${encodeURIComponent(run.blenderModelId)}`} className="text-xs text-port-accent hover:underline">
          {run.modelMediaKey ? 'Published and saved on the item. Open the Blender model' : 'Open the Blender model'}
        </Link>
      )}
      {!sceneRun && Array.isArray(run.findings) && (run.findings.length
        ? <ul className="space-y-1 text-xs" aria-label="Findings">{run.findings.map((f, i) => (
            <li key={`${run.id}-${i}`}><span className={`font-medium ${SEVERITY_TONE[f.severity]}`}>{f.severity}</span> · {f.target}: {f.summary}{f.suggestedFix ? ` Fix: ${f.suggestedFix}` : ''}</li>
          ))}</ul>
        : <p className="text-xs text-port-text-muted">No findings.</p>)}
      {Array.isArray(run.actions) && (run.actions.length
        ? <ul className="space-y-1 text-xs" aria-label="Actions">{run.actions.map((a, i) => (
            <li key={`${run.id}-${i}`}>{a.outcome === 'queued' ? 'Queued' : a.outcome === 'skipped' ? 'Skipped' : 'Failed'}: new {a.slot} {a.action === 'make-view' ? 'view' : `${a.type} map`}{a.note ? `. ${a.note}` : ''}</li>
          ))}</ul>
        : <p className="text-xs text-port-text-muted">It made no changes.</p>)}
      {run.stage && run.status === 'running' && <p role="status">{run.stage}</p>}
      {run.preparedSteps?.length > 0 && <ul className="space-y-1 text-sm">{run.preparedSteps.map((step) => (
        <li key={step.label}>
          {step.kind === 'size' ? 'Estimated real size' : `Made the ${step.view} ${step.kind === 'view' ? 'view' : step.type === 'depth' ? 'depth map' : 'normal map'}`}
          {(step.prompt || step.dimensions) && <details className="text-xs"><summary className="cursor-pointer">Sent prompt</summary>
            <pre className="whitespace-pre-wrap break-words">{step.prompt || run.sizePrompt}</pre></details>}
        </li>
      ))}</ul>}
      {run.prompt && (
        <details className="text-xs">
          <summary className="cursor-pointer text-port-text-muted">Sent prompt</summary>
          <pre className="mt-1 whitespace-pre-wrap break-words rounded bg-port-bg p-2 text-port-text">{run.prompt}</pre>
        </details>
      )}
      <div className="flex flex-wrap gap-1">
        {(run.status === 'running' || run.status === 'queued') && <button type="button" className="port-btn port-btn-secondary text-xs" disabled={busy} onClick={onStop}><Square size={12} aria-hidden="true" /> Stop</button>}
        {canImprove && <button type="button" className="port-btn port-btn-secondary text-xs" disabled={busy || Boolean(improveProblem)} title={improveProblem || undefined} onClick={onImprove}>Improve</button>}
        {canReview && <button type="button" className="port-btn port-btn-secondary text-xs" disabled={busy || Boolean(reviewProblem)} title={reviewProblem || undefined} onClick={onReviewAgain}>Check again</button>}
      </div>
      {canImprove && improveProblem && <p className="text-xs text-port-warning">Improve: {improveProblem}</p>}
      {canReview && reviewProblem && <p className="text-xs text-port-warning">Check again: {reviewProblem}</p>}
    </li>
  );
}

/**
 * The world's runs, and the review → improve runs on its concepts (#25618).
 * Any run can be followed up by a new review with any agent.
 */
export default function WorldRunsTab({ project, onSaved }) {
  const concepts = (project.conceptItems || []).filter((c) => c.item);
  const [catalogId, setCatalogId] = useState('');
  const [override, setOverride] = useState(null);
  const [preview, setPreview] = useState(null);
  const chosen = catalogId || concepts[0]?.catalogId || '';
  const nameOf = (id) => concepts.find((c) => c.catalogId === id)?.item.name || 'Removed item';
  const picked = agentBody(override);
  // A run keeps the provider's id; the jobs of the world know its name.
  const providerNames = new Map(Object.values(project.agents).map((a) => [a.providerId, a.providerName]));
  const who = (agent) => agentText({ ...agent, providerName: providerNames.get(agent.providerId) });
  const reviewProblem = runRoleProblem(project, 'review', picked);
  const improveProblem = runRoleProblem(project, 'improve', picked);
  const withAgent = (input) => (picked ? { ...input, agent: picked } : input);
  const review = () => withAgent({ kind: 'review', target: { type: 'concept', catalogId: chosen } });

  const [act, busy] = useAsyncAction(async (call) => onSaved(await call()), { errorMessage: 'Could not complete that' });
  const [compose, composing] = useAsyncAction(async () => setPreview(await composeWorldRun(project.id, review(), { silent: true })),
    { errorMessage: 'Could not build the prompt' });
  const runs = (project.runs || []).filter((r) => r.kind !== 'concept').reverse();

  return (
    <div className="max-w-4xl min-w-0 space-y-6">
      <section className="space-y-2" aria-labelledby="world-run-history">
        <h2 id="world-run-history" className="text-sm font-semibold text-port-text">Recent activity</h2>
        {runs.length === 0 ? <p className="text-xs text-port-text-muted">Nothing started yet. Make a model in Assets to see progress here.</p> : (
          <ul className="space-y-2">
            {runs.map((run) => (
              <RunCard key={run.id} run={run} who={who} name={run.target ? nameOf(run.target.catalogId) : SCENE_RUN_KINDS.has(run.kind) ? 'the scene' : 'new items'} busy={busy}
                improveProblem={improveProblem} reviewProblem={reviewProblem}
                onStop={() => act(() => cancelWorldRun(project.id, run.id, { silent: true }))}
                onImprove={() => act(() => startWorldRun(project.id, withAgent({ kind: 'improve', target: run.target, parentRunId: run.id }), { silent: true }))}
                onReviewAgain={() => act(() => followUpWorldRun(project.id, run.id, withAgent({}), { silent: true }))} />
            ))}
          </ul>
        )}
      </section>
      <p className="text-xs text-port-text-muted">
        Choose an AI for each job in Settings under <Link to={worldProjectPath(project.id, 'settings')} className="text-port-accent hover:underline">Who does the work</Link>.
      </p>

      <section className="space-y-2" aria-labelledby="world-review">
        <h2 id="world-review" className="text-sm font-semibold text-port-text">Check an item's pictures and maps</h2>
        {concepts.length === 0 ? <p className="text-xs text-port-text-muted">Add a cast member, object or place in Assets first.</p> : (
          <>
            <div className="flex flex-wrap items-end gap-3">
              <label htmlFor="world-review-concept" className="flex min-w-0 max-w-full flex-col gap-1 text-xs text-port-text-muted">
                Item
                <select id="world-review-concept" value={chosen} onChange={(e) => { setCatalogId(e.target.value); setPreview(null); }}
                  className="max-w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text">
                  {concepts.map((c) => <option key={c.catalogId} value={c.catalogId}>{c.item.name}</option>)}
                </select>
              </label>
              <div className="min-w-[min(100%,16rem)]">
                <WorldAgentPicker label="AI to use" value={override} emptyLabel={blankAgentLabel(project.agents.reviewer)} capability="imageReview" disabled={busy}
                  onChange={(value) => { setOverride(value); setPreview(null); }} />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="port-btn port-btn-secondary" disabled={composing || busy || Boolean(reviewProblem)} onClick={() => compose()}>Preview prompt</button>
              <button type="button" className="port-btn port-btn-primary" disabled={busy || Boolean(reviewProblem)}
                onClick={() => act(() => startWorldRun(project.id, review(), { silent: true }))}>Check it</button>
            </div>
            <RoleProblem projectId={project.id} reason={reviewProblem} />
            {preview && (
              <div className="rounded border border-port-border p-2 space-y-1 text-xs">
                <p className="text-port-text-muted">Uses {agentText(preview.agent)} with {preview.images.length} image{preview.images.length === 1 ? '' : 's'}: {preview.images.map((i) => i.label).join('; ')}</p>
                <pre className="whitespace-pre-wrap break-words rounded bg-port-bg p-2 text-port-text">{preview.prompt}</pre>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
