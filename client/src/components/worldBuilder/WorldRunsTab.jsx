import { useState } from 'react';
import { Square } from '../icons';
import { Link } from '../../lib/router/index.js';
import WorldAgentPicker from './WorldAgentPicker';
import useAsyncAction from '../../hooks/useAsyncAction';
import { formatDateTime } from '../../lib/formatters';
import {
  cancelWorldRun, composeWorldRun, followUpWorldRun, setWorldRoles, startWorldRun,
} from '../../services/apiWorldBuilder.js';

const ROLES = [
  ['concept', 'Concept', 'Designs new concepts on the Concepts tab now. Runs without host tools.', 'authoringOneShot'],
  ['modeler', 'Modeler', 'Builds an approved concept into a Blender model now. Needs a provider that can look at images without host tools.', 'imageReview'],
  ['assembler', 'Assembler', 'Lays out the scene on the Scene tab now: where each asset stands and the named anchors. Needs a provider that can look at images without host tools.', 'imageReview'],
  ['rigger', 'Rigger', 'Rigs a built cast member or object now: joints on its moving parts and the actions scenes use. Needs a provider that can look at images without host tools.', 'imageReview'],
  ['animator', 'Animator', 'Writes what the cast and props do in the scene from a brief on the Scene tab now. Runs without host tools.', 'authoringOneShot'],
  ['director', 'Director', 'Shoots and lights the scene from an instruction on the Direct tab now. Runs without host tools.', 'authoringOneShot'],
  ['reviewer', 'Reviewer', 'Reviews concepts and their maps, renders of each built model against its views, renders of the scene layout, and contact sheets of the scene\'s beats and shots. Needs a provider that can look at images without host tools.', 'imageReview'],
  ['editor', 'Editor', 'Acts on a review now. Runs without host tools.', 'authoringOneShot'],
];
const SEVERITY_TONE = { blocker: 'text-port-error', major: 'text-port-warning', minor: 'text-port-text-muted' };
const STATUS_TONE = { running: 'text-port-accent', complete: 'text-port-success', failed: 'text-port-error', canceled: 'text-port-text-muted', queued: 'text-port-text-muted' };

// Blank model or effort means the provider's default; send null for those.
const agentBody = (value) => (value?.providerId ? { providerId: value.providerId, model: value.model || null, effort: value.effort || null } : undefined);
const agentText = (agent) => (agent ? [agent.providerId, agent.model, agent.effort && `${agent.effort} effort`].filter(Boolean).join(' · ') : 'Active provider');

// A review that saw only some beats says which, so its verdict is not read as covering them all.
const sampleText = (review) => {
  const [shown, count, noun] = Array.isArray(review.shotsShown) ? [review.shotsShown, review.shotCount, 'shots'] : [review.beatsShown, review.beatCount, 'beats'];
  return Array.isArray(shown) && count > shown.length ? ` on ${noun} ${shown.join(', ')} of ${count}` : '';
};

// Runs on the whole scene: their attempts are layouts or beat lists, reviewed in rounds.
const SCENE_RUN_KINDS = new Set(['assemble', 'animate', 'direct']);
const ATTEMPT_NOUN = { assemble: ['Layouts', 'Layout'], animate: ['Beat lists', 'Beats'], direct: ['Directions', 'Direction'] };

function RunCard({ run, name, busy, onStop, onImprove, onReviewAgain }) {
  const sceneRun = SCENE_RUN_KINDS.has(run.kind);
  return (
    <li className="rounded border border-port-border p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-port-text">
          <span className="capitalize">{run.kind}</span> · {name}
          <span className={`ml-2 text-xs ${STATUS_TONE[run.status] || ''}`}>{run.status}{run.verdict ? ` (${run.verdict === 'pass' ? 'passes' : 'needs work'})` : ''}</span>
        </p>
        <p className="text-xs text-port-text-muted">{agentText(run.agent)}{run.reviewer ? ` · reviewed by ${agentText(run.reviewer)}` : ''}{run.startedAt ? ` · ${formatDateTime(run.startedAt)}` : ''}</p>
      </div>
      {run.brief && <p className="text-xs text-port-text-muted">Brief: {run.brief}</p>}
      {Array.isArray(run.proposals) && <p className="text-xs text-port-text">Proposed: {run.proposals.map((p) => `${p.name}${p.catalogId ? ' (saved)' : ''}`).join(', ')}</p>}
      {run.error && <p role="status" className="text-xs text-port-error">{run.error}</p>}
      {sceneRun && Array.isArray(run.attempts) && run.attempts.length > 0 && (
        <ul className="space-y-1 text-xs" aria-label={ATTEMPT_NOUN[run.kind][0]}>{run.attempts.map((a) => (
          <li key={`${a.round}-${a.attempt}`}>{ATTEMPT_NOUN[run.kind][1]} {a.attempt}{a.round ? ` (round ${a.round + 1})` : ''}: {a.saved ? 'passed the checks and saved' : a.changed ? 'not saved: the scene changed meanwhile, so it was asked again' : `failed the checks (${a.findings.map((f) => f.code).join(', ')})`}{a.notes ? `. ${a.notes}` : ''}</li>
        ))}</ul>
      )}
      {sceneRun && Array.isArray(run.reviews) && run.reviews.length > 0 && (
        <ul className="space-y-1 text-xs" aria-label="Scene reviews">{run.reviews.map((r) => (
          <li key={r.round}>Review {r.round + 1}: {r.verdict === 'pass' ? 'passes' : 'needs work'}{sampleText(r)}
            {r.findings.length > 0 && (
              <ul className="ml-4 space-y-0.5">{r.findings.map((f, j) => (
                <li key={`${r.round}-${j}`}><span className={`font-medium ${SEVERITY_TONE[f.severity]}`}>{f.severity}</span> · {f.target}: {f.summary}</li>
              ))}</ul>
            )}</li>
        ))}</ul>
      )}
      {!sceneRun && Array.isArray(run.attempts) && run.attempts.length > 0 && (
        <ul className="space-y-1 text-xs" aria-label="Builds">{run.attempts.map((a, i) => (
          <li key={a.buildId}>Build {i + 1}: {a.publishable ? 'no errors' : a.status === 'complete' ? `${a.findings.filter((f) => f.severity === 'error').length} error(s)` : a.status}
            {a.findings.length > 0 && ` (${a.findings.map((f) => f.code).join(', ')})`}{a.error ? `. ${a.error}` : ''}
            {a.review?.verdict && `. Review: ${a.review.verdict === 'pass' ? 'passes' : 'needs work'}`}
            {a.review?.findings?.length > 0 && (
              <ul className="ml-4 space-y-0.5">{a.review.findings.map((f, j) => (
                <li key={`${a.buildId}-${j}`}><span className={`font-medium ${SEVERITY_TONE[f.severity]}`}>{f.severity}</span> · {f.target}: {f.summary}</li>
              ))}</ul>
            )}
            {a.review?.note && `. ${a.review.note}`}</li>
        ))}</ul>
      )}
      {run.notes && <p className="text-xs text-port-text-muted">{run.kind === 'rig' ? 'Rigger' : 'Modeler'}: {run.notes}</p>}
      {Array.isArray(run.rigActions) && run.rigActions.length > 0 && <p className="text-xs text-port-text">Actions it can play: {run.rigActions.join(', ')}</p>}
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
        : <p className="text-xs text-port-text-muted">The editor made no changes.</p>)}
      {run.prompt && (
        <details className="text-xs">
          <summary className="cursor-pointer text-port-text-muted">Sent prompt</summary>
          <pre className="mt-1 whitespace-pre-wrap break-words rounded bg-port-bg p-2 text-port-text">{run.prompt}</pre>
        </details>
      )}
      <div className="flex flex-wrap gap-1">
        {(run.status === 'running' || run.status === 'queued') && <button type="button" className="port-btn-secondary text-xs inline-flex items-center gap-1" disabled={busy} onClick={onStop}><Square size={12} aria-hidden="true" /> Stop</button>}
        {run.kind === 'review' && run.status === 'complete' && run.findings?.length > 0 && <button type="button" className="port-btn-secondary text-xs" disabled={busy} onClick={onImprove}>Improve</button>}
        {run.status !== 'running' && run.status !== 'queued' && run.target && <button type="button" className="port-btn-secondary text-xs" disabled={busy} onClick={onReviewAgain}>Review again</button>}
      </div>
    </li>
  );
}

/**
 * Who does each World Builder job (provider > model > effort), and the review
 * → improve runs on the world's concepts (#25618). Any run can be followed up
 * by a new review with any agent.
 */
export default function WorldRunsTab({ project, onSaved }) {
  const concepts = (project.conceptItems || []).filter((c) => c.item);
  const [catalogId, setCatalogId] = useState('');
  const [override, setOverride] = useState(null);
  const [preview, setPreview] = useState(null);
  const chosen = catalogId || concepts[0]?.catalogId || '';
  const nameOf = (id) => concepts.find((c) => c.catalogId === id)?.item.name || 'Removed item';
  const runBody = (kind, extra = {}) => ({ kind, target: { type: 'concept', catalogId: chosen }, ...(agentBody(override) ? { agent: agentBody(override) } : {}), ...extra });

  const [act, busy] = useAsyncAction(async (call) => onSaved(await call()), { errorMessage: 'Could not complete that' });
  const [compose, composing] = useAsyncAction(async () => setPreview(await composeWorldRun(project.id, runBody('review'), { silent: true })),
    { errorMessage: 'Could not build the review' });
  const saveRole = (role, value) => act(() => setWorldRoles(project.id, { [role]: agentBody(value) ?? null }, { silent: true }));
  const runs = [...(project.runs || [])].reverse();

  return (
    <div className="max-w-4xl min-w-0 space-y-6">
      <section className="space-y-2" aria-labelledby="world-roles">
        <h2 id="world-roles" className="text-sm font-semibold text-port-text">Roles</h2>
        <p className="text-xs text-port-text-muted">Pick the provider, model and effort for each job. A blank role uses the active provider.</p>
        <div className="grid gap-3 md:grid-cols-2">
          {ROLES.map(([role, label, help, capability]) => (
            <div key={role} className="rounded border border-port-border p-2 space-y-1">
              <WorldAgentPicker label={label} value={project.roles?.[role] || null} emptyLabel="Active provider" capability={capability} disabled={busy}
                onChange={(value) => saveRole(role, value)} />
              <p className="text-[11px] text-port-text-muted">{help}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="space-y-2" aria-labelledby="world-review">
        <h2 id="world-review" className="text-sm font-semibold text-port-text">Review a concept</h2>
        {concepts.length === 0 ? <p className="text-xs text-port-text-muted">Add a concept on the Concepts tab first.</p> : (
          <>
            <div className="flex flex-wrap items-end gap-3">
              <label htmlFor="world-review-concept" className="flex flex-col gap-1 text-xs text-port-text-muted">
                Concept
                <select id="world-review-concept" value={chosen} onChange={(e) => { setCatalogId(e.target.value); setPreview(null); }}
                  className="rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text">
                  {concepts.map((c) => <option key={c.catalogId} value={c.catalogId}>{c.item.name}</option>)}
                </select>
              </label>
              <div className="min-w-64">
                <WorldAgentPicker label="Agent for this run" value={override} emptyLabel="Role's agent" capability="imageReview" disabled={busy}
                  onChange={(value) => { setOverride(value); setPreview(null); }} />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="port-btn-secondary text-sm" disabled={composing || busy} onClick={() => compose()}>Preview review</button>
              <button type="button" className="port-btn-primary text-sm" disabled={busy}
                onClick={() => act(() => startWorldRun(project.id, runBody('review'), { silent: true }))}>Start review</button>
            </div>
            {preview && (
              <div className="rounded border border-port-border p-2 space-y-1 text-xs">
                <p className="text-port-text-muted">Runs on {agentText(preview.agent)} with {preview.images.length} image{preview.images.length === 1 ? '' : 's'}: {preview.images.map((i) => i.label).join('; ')}</p>
                <pre className="whitespace-pre-wrap break-words rounded bg-port-bg p-2 text-port-text">{preview.prompt}</pre>
              </div>
            )}
          </>
        )}
      </section>

      <section className="space-y-2" aria-labelledby="world-run-history">
        <h2 id="world-run-history" className="text-sm font-semibold text-port-text">Runs</h2>
        {runs.length === 0 ? <p className="text-xs text-port-text-muted">No runs yet.</p> : (
          <ul className="space-y-2">
            {runs.map((run) => (
              <RunCard key={run.id} run={run} name={run.target ? nameOf(run.target.catalogId) : SCENE_RUN_KINDS.has(run.kind) ? 'the scene' : 'new concepts'} busy={busy}
                onStop={() => act(() => cancelWorldRun(project.id, run.id, { silent: true }))}
                onImprove={() => act(() => startWorldRun(project.id, { kind: 'improve', target: run.target, parentRunId: run.id,
                  ...(agentBody(override) ? { agent: agentBody(override) } : {}) }, { silent: true }))}
                onReviewAgain={() => act(() => followUpWorldRun(project.id, run.id, agentBody(override) ? { agent: agentBody(override) } : {}, { silent: true }))} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
