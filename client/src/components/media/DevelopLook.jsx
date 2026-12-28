/**
 * Develop look (#25119): turn a reference frame into an editable lighting and color plan for the film
 * or one shot. The preview is the server's stateless plan (`POST /api/film-styles/look-development/preview`);
 * nothing is saved until Apply, which hands only the checked Film Look fields to the editor's own
 * versioned save. A plan previewed against an older `revision` is refused as stale.
 */
import { useId, useState } from 'react';
import { previewLookDevelopment } from '../../services/apiFilmStyles.js';
import { applyLookChanges, LOOK_AXES, LOOK_OBSERVED_AXES } from '../../../../server/lib/film/look/lookDevelopment.js';
import VisionProviderPicker from '../universe/VisionProviderPicker.jsx';
import DataTable, { DataTableHead, DataTableHeaderCell } from '../ui/DataTable.jsx';
import DraftNumber from '../ui/DraftNumber.jsx';
import { FILM_LOOK_CONTROLS } from '../../lib/filmLook.js';

const field = 'min-h-[44px] min-w-0 rounded border border-port-border bg-port-bg px-2 py-1 text-xs pointer-fine:sm:min-h-0';
const AXIS_LABEL = Object.fromEntries(LOOK_AXES.map((axis) => [axis.id, axis.label]));
const BASIS_LABEL = { measured: 'Measured', inferred: 'Inferred', manual: 'Typed', unanswered: 'Unanswered' };

/** A studio sample's served path as a frame reference the preview accepts, or null (data:, blob: and remote sources are not files). */
export function sampleFrameRef(sample) {
  const path = typeof sample?.src === 'string' ? sample.src.split(/[?#]/)[0] : '';
  const match = /^\/data\/(images|videos)\/([^/]+)$/.exec(path);
  if (!match) return null;
  const filename = decodeURIComponent(match[2]);
  return match[1] === 'images'
    ? { kind: 'image', filename, label: sample.label }
    : { kind: 'video', filename, atSec: 0, label: sample.label };
}

function referenceFrom(kind, ref) {
  if (kind === 'image' && ref.filename.trim()) return { kind, filename: ref.filename.trim() };
  if (kind === 'video' && ref.filename.trim()) return { kind, filename: ref.filename.trim(), atSec: Math.max(0, Number(ref.atSec) || 0) };
  if (kind === 'mood-board-item' && ref.boardId.trim() && ref.itemId.trim()) return { kind, boardId: ref.boardId.trim(), itemId: ref.itemId.trim() };
  return null;
}

const initialChecks = (plan) => Object.fromEntries((plan?.filmLook.changes || []).map((change) => [change.id, { on: true, after: change.after }]));

function List({ title, items }) {
  if (!items?.length) return null;
  return (
    <div>
      <p className="font-medium text-port-text">{title}</p>
      <ul className="list-disc space-y-0.5 pl-4 text-port-text-muted">{items.map((item) => <li key={item}>{item}</li>)}</ul>
    </div>
  );
}

export default function DevelopLook({
  samples = [],
  shot = null,
  filmLook = null,
  shotLook = null,
  overriddenShots = [],
  revision = null,
  disabled = false,
  onApply,
}) {
  const id = useId();
  const [refKind, setRefKind] = useState('image');
  const [ref, setRef] = useState({ filename: '', atSec: 0, boardId: '', itemId: '' });
  const [sourceId, setSourceId] = useState('');
  const [scope, setScope] = useState(shot ? 'shot' : 'film');
  const [mode, setMode] = useState('manual');
  const [vision, setVision] = useState({ providerId: null, model: null });
  const [axes, setAxes] = useState({});
  const [elements, setElements] = useState('');
  const [plan, setPlan] = useState(null);
  const [checks, setChecks] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const sources = samples.map((sample) => ({ sample, frame: sampleFrameRef(sample) })).filter(({ frame }) => frame);
  const source = sources.find(({ sample }) => sample.id === sourceId)?.frame || null;
  const reference = referenceFrom(refKind, ref);
  const shotScope = scope === 'shot' && shot;
  const imageCount = (reference ? 1 : 0) + (source ? 1 : 0);
  const canPreview = !busy && (mode === 'manual' || (reference && vision.model));

  const runPreview = async () => {
    setBusy(true);
    setError(null);
    const manualAxes = Object.fromEntries(Object.entries(axes).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v));
    const body = {
      mode,
      reference,
      source,
      manual: {
        reference: manualAxes,
        sourceElements: source ? elements.split(',').map((item) => item.trim()).filter(Boolean).slice(0, 12) : [],
      },
      current: { filmLook, shotLook: shotScope ? shotLook : null },
      scope: shotScope ? { kind: 'shot', sceneId: shot.sceneId, label: shot.label } : { kind: 'film' },
      overriddenShots: shotScope ? [] : overriddenShots,
      ...(mode === 'vision' ? { providerId: vision.providerId || undefined, model: vision.model || undefined } : {}),
    };
    try {
      const next = await previewLookDevelopment(body, { silent: true });
      setPlan({ ...next, revision });
      setChecks(initialChecks(next));
      // Seed the editable notes with the plan's answers so a re-preview starts from them.
      setAxes((current) => ({
        ...Object.fromEntries(next.breakdown.filter((row) => LOOK_OBSERVED_AXES.includes(row.id) && row.reference).map((row) => [row.id, row.reference])),
        ...Object.fromEntries(Object.entries(current).filter(([, v]) => v.trim())),
      }));
    } catch (err) {
      setError(err?.message || 'The look plan could not be built.');
    } finally {
      setBusy(false);
    }
  };

  const apply = () => {
    if (plan.revision !== revision) {
      setError('The look changed since this preview. Preview again before applying.');
      return;
    }
    const chosen = plan.filmLook.changes.filter((change) => checks[change.id]?.on).map((change) => ({ id: change.id, after: checks[change.id].after }));
    if (!chosen.length) return;
    onApply({
      scope: plan.scope.kind,
      sceneId: plan.scope.sceneId,
      look: applyLookChanges(plan.filmLook.base, chosen),
    });
    setPlan(null);
  };

  const checkedCount = plan ? plan.filmLook.changes.filter((change) => checks[change.id]?.on).length : 0;

  return (
    <div className="space-y-2 text-xs">
      <p className="text-[11px] text-port-text-muted">
        Read a reference for light and color only. It never becomes a cast, composition or generation input.
      </p>
      <fieldset className="flex flex-wrap items-center gap-2" disabled={disabled}>
        <label htmlFor={`${id}-ref-kind`} className="text-port-text-muted">Reference</label>
        <select id={`${id}-ref-kind`} className={field} value={refKind} onChange={(e) => setRefKind(e.target.value)}>
          <option value="image">Gallery image</option>
          <option value="video">Video frame</option>
          <option value="mood-board-item">Mood Board item</option>
        </select>
        {refKind === 'mood-board-item' ? (
          <>
            <label htmlFor={`${id}-board`} className="sr-only">Board ID</label>
            <input id={`${id}-board`} className={`${field} w-28`} placeholder="Board ID" value={ref.boardId} onChange={(e) => setRef({ ...ref, boardId: e.target.value })} />
            <label htmlFor={`${id}-item`} className="sr-only">Item ID</label>
            <input id={`${id}-item`} className={`${field} w-28`} placeholder="Item ID" value={ref.itemId} onChange={(e) => setRef({ ...ref, itemId: e.target.value })} />
          </>
        ) : (
          <>
            <label htmlFor={`${id}-file`} className="sr-only">Reference file name</label>
            <input id={`${id}-file`} className={`${field} min-w-0 flex-1`} placeholder={refKind === 'video' ? 'video.mp4' : 'image.png'} value={ref.filename} onChange={(e) => setRef({ ...ref, filename: e.target.value })} />
            {refKind === 'video' && (
              <>
                <label htmlFor={`${id}-at`} className="text-port-text-muted">At (s)</label>
                <input id={`${id}-at`} type="number" min={0} step={0.1} className={`${field} w-20`} value={ref.atSec} onChange={(e) => setRef({ ...ref, atSec: e.target.value })} />
              </>
            )}
          </>
        )}
      </fieldset>
      <fieldset className="flex flex-wrap items-center gap-2" disabled={disabled}>
        <label htmlFor={`${id}-source`} className="text-port-text-muted">Take</label>
        <select id={`${id}-source`} className={`${field} min-w-0 flex-1`} value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
          <option value="">No footage (plan a capture)</option>
          {sources.map(({ sample }) => <option key={sample.id} value={sample.id}>{sample.label}</option>)}
        </select>
        <label htmlFor={`${id}-scope`} className="text-port-text-muted">Apply to</label>
        <select id={`${id}-scope`} className={field} value={shotScope ? 'shot' : 'film'} onChange={(e) => setScope(e.target.value)}>
          <option value="film">Whole film</option>
          {shot && <option value="shot">{`Shot ${shot.label || shot.sceneId}`}</option>}
        </select>
      </fieldset>
      {source && (
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={`${id}-elements`} className="text-port-text-muted">Visible in the take</label>
          <input id={`${id}-elements`} className={`${field} min-w-0 flex-1`} placeholder="window, table lamp, plaster wall" value={elements} onChange={(e) => setElements(e.target.value)} />
        </div>
      )}
      <details className="rounded border border-port-border bg-port-bg/40 p-2">
        <summary className="cursor-pointer text-port-text">Reference notes (editable breakdown)</summary>
        <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
          {LOOK_OBSERVED_AXES.map((axis) => (
            <div key={axis} className="flex min-w-0 flex-col gap-0.5">
              <label htmlFor={`${id}-axis-${axis}`} className="text-[11px] text-port-text-muted">{AXIS_LABEL[axis]}</label>
              <input id={`${id}-axis-${axis}`} className={field} value={axes[axis] || ''} onChange={(e) => setAxes({ ...axes, [axis]: e.target.value })} />
            </div>
          ))}
        </div>
      </details>
      <fieldset className="flex flex-wrap items-center gap-3" disabled={disabled}>
        <legend className="sr-only">Analysis</legend>
        <label className="inline-flex items-center gap-1"><input type="radio" name={`${id}-mode`} checked={mode === 'manual'} onChange={() => setMode('manual')} /> Manual (local)</label>
        <label className="inline-flex items-center gap-1"><input type="radio" name={`${id}-mode`} checked={mode === 'vision'} onChange={() => setMode('vision')} /> Vision model</label>
      </fieldset>
      {mode === 'vision' && (
        <div className="space-y-1 rounded border border-port-warning/40 bg-port-warning/10 p-2">
          <VisionProviderPicker onChange={setVision} />
          <p className="text-[11px] text-port-text-muted">
            {reference ? `Sends ${imageCount} image${imageCount === 1 ? '' : 's'} to the chosen provider. A paid provider bills this call.` : 'Pick a reference frame for the vision model to read.'}
          </p>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="port-btn port-btn-secondary min-h-[44px] pointer-fine:sm:min-h-0" disabled={disabled || !canPreview} onClick={runPreview}>
          {busy ? 'Reading…' : plan ? 'Preview again' : 'Preview plan'}
        </button>
      </div>
      {error && <p role="alert" className="text-port-error">{error}</p>}

      {plan && (
        <section aria-label="Look plan" className="space-y-2 rounded border border-port-border bg-port-bg/40 p-2">
          <DataTable caption="Look plan axis breakdown" className="w-full table-fixed text-left">
            <DataTableHead><tr className="text-port-text-muted"><DataTableHeaderCell className="w-1/4">Axis</DataTableHeaderCell><DataTableHeaderCell>Reference</DataTableHeaderCell>{plan.source && <DataTableHeaderCell>Take</DataTableHeaderCell>}<DataTableHeaderCell className="w-20">Basis</DataTableHeaderCell></tr></DataTableHead>
            <tbody>
              {plan.breakdown.map((row) => (
                <tr key={row.id} className="align-top">
                  <td className="text-port-text-muted">{row.label}</td>
                  <td className="break-words">{row.reference || '—'}</td>
                  {plan.source && <td className="break-words">{row.source || '—'}</td>}
                  <td>{BASIS_LABEL[row.basis]}</td>
                </tr>
              ))}
            </tbody>
          </DataTable>
          <List title="Open questions" items={plan.questions} />
          <List title="Anchored to the take" items={plan.suggestions.map((s) => `${s.element}: ${s.change}`)} />
          <List title="Limitations" items={plan.limitations} />
          <List title="A grade cannot do" items={plan.unsupported.map((u) => `${u.label}: ${u.reason}`)} />
          <List title="Capture or generation guidance" items={plan.guidance.capture} />
          {plan.relight && <List title="Relight (description only)" items={[plan.relight.text]} />}
          <List title="Capture brief" items={plan.captureBrief?.map((c) => `${c.label}: ${c.check}`)} />

          <fieldset className="space-y-1">
            <legend className="font-medium text-port-text">Film Look changes · {plan.scope.label}</legend>
            {!plan.filmLook.changes.length && <p className="text-port-text-muted">No Film Look change suggested.</p>}
            {plan.filmLook.changes.map((change) => {
              const check = checks[change.id];
              const control = FILM_LOOK_CONTROLS.find((entry) => entry.id === change.id);
              return (
                <div key={change.id} className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex min-w-0 items-center gap-1">
                    <input type="checkbox" checked={check.on} onChange={(e) => setChecks({ ...checks, [change.id]: { ...check, on: e.target.checked } })} />
                    {change.label}
                  </label>
                  <span className="text-port-text-muted">{String(change.before)} →</span>
                  {typeof change.after === 'number' ? (
                    <DraftNumber value={check.after} min={control?.min} max={control?.max}
                      onCommit={(after) => setChecks({ ...checks, [change.id]: { ...check, after } })}>
                      {(input) => <input aria-label={`${change.label} value`} type="number" step={0.01} className={`${field} w-20`} {...input} />}
                    </DraftNumber>
                  ) : <span>{String(check.after)}</span>}
                  <span className="w-full text-[11px] text-port-text-muted">{change.evidence}</span>
                </div>
              );
            })}
            <List title="Held" items={plan.filmLook.held.map((h) => `${h.label}: ${h.reason}`)} />
          </fieldset>
          <p className="text-[11px] text-port-text-muted">
            {plan.inputs.external.length
              ? `Read by ${plan.inputs.external.map((e) => `${e.provider}${e.model ? ` · ${e.model}` : ''} (${e.images} image${e.images === 1 ? '' : 's'})`).join(', ')}.`
              : 'Measured on this machine; no provider was called.'}
          </p>
          {plan.inputs.prompt && (
            <details>
              <summary className="cursor-pointer text-port-text-muted">Sent prompt</summary>
              <p className="text-[11px] text-port-text-muted">Additions: {plan.inputs.promptAdditions.map((a) => a.label).join(', ')}</p>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-[11px]">{plan.inputs.prompt}</pre>
            </details>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" className="port-btn port-btn-primary min-h-[44px] pointer-fine:sm:min-h-0" disabled={disabled || !checkedCount} onClick={apply}>
              Apply {checkedCount} checked
            </button>
            <button type="button" className="port-btn port-btn-secondary min-h-[44px] pointer-fine:sm:min-h-0" onClick={() => setChecks(initialChecks(plan))}>Reset</button>
            <button type="button" className="port-btn port-btn-secondary min-h-[44px] pointer-fine:sm:min-h-0" onClick={() => { setPlan(null); setError(null); }}>Cancel</button>
          </div>
        </section>
      )}
    </div>
  );
}
