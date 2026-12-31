import { useCallback, useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { continuityHandoffUrl } from '../../lib/continuityHandoff.js';
import {
  compileContinuity, continuityAffectedShots, continuityCoverageGaps, continuityRangeIssues, resolveShotBindings,
} from '../../../../server/lib/continuity/continuityBindings.js';
import { shotRangesText } from '../../../../server/lib/musicVideo/musicVideoRouteMaps.js';
import useAsyncAction from '../../hooks/useAsyncAction.js';
import useListResource from '../../hooks/useListResource.js';
import {
  deleteContinuityEntity, getContinuityLedger, removeContinuityBinding, saveContinuityBinding, saveContinuityEntity,
} from '../../services/apiContinuity.js';
import ContinuityAuditSettings from './ContinuityAuditSettings.jsx';
import Drawer from '../Drawer.jsx';
import InlineConfirmRow from '../ui/InlineConfirmRow.jsx';
import ListLoadError from '../ui/ListLoadError.jsx';
import ContinuityEntityEditor, {
  CONTINUITY_TYPES, ContinuityDetailsView, continuityButton, continuityInput, entityInput,
} from './ContinuityEntityEditor.jsx';

const silent = { silent: true };
const shotOnly = { kind: 'shot' };
const RANGE_ISSUES = {
  'start-missing': 'starts at a shot that is no longer in this plan',
  'end-missing': 'ends at a shot that is no longer in this plan',
  'end-before-start': 'now ends before the shot it starts at',
};
const shotLabel = (shotIds, shotId) => (shotIds.includes(shotId) ? `shot ${shotIds.indexOf(shotId) + 1}` : `shot ${shotId}`);

// A range whose endpoint left the plan or was reordered applies nowhere until the author repairs it.
// Derived from the loaded bindings, so it follows this drawer's own edits.
function RangeIssues({ ledger, saving, onRemove }) {
  const issues = continuityRangeIssues(ledger.bindings, ledger.shotIds);
  if (!issues.length) return null;
  const names = new Map(ledger.entities.map(entity => [entity.id, entity.name]));
  return <div role="alert" className="space-y-1 rounded border border-port-warning p-2 text-sm">
    <p>These bindings no longer apply anywhere. Bind them again from a shot in this plan or remove them.</p>
    <ul className="list-disc space-y-1 pl-5">
      {issues.map(issue => <li key={`${issue.entityId}:${issue.shotId}`} className="break-words">
        {names.get(issue.entityId) ?? 'An entity'} from {shotLabel(ledger.shotIds, issue.shotId)} {RANGE_ISSUES[issue.reason]}
        {issue.endShotId ? ` (${issue.endShotId})` : ''}
        {onRemove && <button type="button" className={`ml-2 ${continuityButton}`} disabled={saving}
          onClick={() => onRemove(issue)}>Remove binding</button>}
      </li>)}
    </ul>
  </div>;
}

// Advice, never a gate: something in the scene is unbound in a later shot of it, so it can vanish from the picture.
function CoverageGaps({ ledger, saving, onExtend }) {
  const gaps = continuityCoverageGaps(ledger);
  if (!gaps.length) return null;
  const names = new Map(ledger.entities.map(entity => [entity.id, entity.name]));
  return <section aria-label="Missing partway through a scene" className="space-y-1 rounded border border-port-border p-2 text-sm">
    <p>These start in a scene but are not bound in every later shot of it. The shots listed are prompted and checked without them.
      If something leaves on purpose, ignore this or mute it in those shots.</p>
    <ul className="list-disc space-y-1 pl-5">
      {gaps.map(gap => {
        const numbers = gap.missingShotIds.map(id => ledger.shotIds.indexOf(id) + 1);
        const shots = `${numbers.length === 1 ? 'shot' : 'shots'} ${shotRangesText(numbers)}`;
        return <li key={`${gap.entityId}:${gap.shotId}`} className="break-words">
          {names.get(gap.entityId)} is in {ledger.shotScenes[ledger.shotIds.indexOf(gap.endShotId)]} but not in {shots} of that scene.
          {onExtend && <button type="button" className={`ml-2 ${continuityButton}`} disabled={saving}
            onClick={() => onExtend(gap)}>Extend to {shots}</button>}
        </li>;
      })}
    </ul>
  </section>;
}

function BindingEditor({ entity, binding, otherShots, saving, onSave, onCancel }) {
  const id = useId();
  const [range, setRange] = useState(binding?.range ?? (entity.type === 'state_transition' ? { kind: 'onward' } : shotOnly));
  const [seconds, setSeconds] = useState((entity.type === 'state_transition' ? binding?.fromSeconds : null) ?? '');
  return <form onSubmit={event => {
    event.preventDefault();
    onSave({
      range: range.kind === 'through' ? { kind: 'through', shotId: range.shotId } : { kind: range.kind },
      fromSeconds: seconds === '' ? null : Number(seconds),
      muted: binding?.muted ?? false,
      override: binding?.override ?? null,
    });
  }}>
    <fieldset className="space-y-2" disabled={saving}>
      <label htmlFor={`${id}-range`} className="block">Applies to
        <select id={`${id}-range`} className={continuityInput} value={range.kind}
          onChange={event => setRange({ kind: event.target.value, shotId: otherShots[0]?.id })}>
          <option value="shot">This shot</option>
          {otherShots.length > 0 && <option value="through">Through a later shot</option>}
          <option value="onward">This shot and all later shots</option>
        </select>
      </label>
      {range.kind === 'through' && <label htmlFor={`${id}-end`} className="block">Last shot
        <select id={`${id}-end`} className={continuityInput} required value={range.shotId}
          onChange={event => setRange({ kind: 'through', shotId: event.target.value })}>
          <option value="">Select a shot</option>
          {otherShots.map(shot => <option key={shot.id} value={shot.id}>Shot {shot.number}</option>)}
        </select>
      </label>}
      {entity.type === 'state_transition' && <label htmlFor={`${id}-time`} className="block">Starts at seconds into this shot
        <input id={`${id}-time`} type="number" min={0} max={86400} step="any" className={continuityInput}
          value={seconds} onChange={event => setSeconds(event.target.value)} placeholder="Shot start" />
      </label>}
      <div className="flex gap-2">
        <button type="submit" className={continuityButton}>Save binding</button>
        <button type="button" className={continuityButton} onClick={onCancel}>Cancel</button>
      </div>
    </fieldset>
  </form>;
}

function LedgerContents({ kind, projectId, draftId, shotId, bindable, unbindableReason, unbindableAction = null, onChange, handoff }) {
  const [editor, setEditor] = useState(null);
  const [auditOpen, setAuditOpen] = useState(false);
  // A Film scope also names its saved draft version: bindings are per version, entities per work.
  const scope = draftId ? { kind, id: projectId, draftId } : { kind, id: projectId };
  const fetchLedger = useCallback(async () => [await getContinuityLedger(draftId ? { kind, id: projectId, draftId } : { kind, id: projectId }, silent)],
    [kind, projectId, draftId]);
  const { items, setItems, error, state, retry } = useListResource(fetchLedger, { retainOnRetry: true });
  const ledger = items[0];
  const [mutate, saving] = useAsyncAction(async (action, update) => {
    const result = await action();
    setItems(([current]) => [update(current, result)]);
    setEditor(null);
    onChange?.();
  });
  const setBinding = (entityId, input, onShotId = shotId) => mutate(
    () => saveContinuityBinding(scope, onShotId, entityId, input, silent),
    (current, binding) => ({ ...current, bindings: [
      ...current.bindings.filter(row => row.entityId !== entityId || row.shotId !== onShotId), binding,
    ] }),
  );
  // Only the range changes: the starting shot keeps its own mute and exception.
  const extendBinding = ({ entityId, shotId: from, endShotId }) => {
    const { muted = false, override = null, fromSeconds = null } = ledger.bindings
      .find(row => row.entityId === entityId && row.shotId === from) ?? {};
    return setBinding(entityId, { muted, override, fromSeconds, range: { kind: 'through', shotId: endShotId } }, from);
  };
  const clearBinding = (entityId, fromShotId = shotId) => mutate(
    () => removeContinuityBinding(scope, fromShotId, entityId, silent),
    current => ({ ...current, bindings: current.bindings.filter(row => row.entityId !== entityId || row.shotId !== fromShotId) }),
  );

  if (!ledger && state === 'loading') return <p role="status">Loading continuity ledger…</p>;
  if (!ledger) return <ListLoadError what="the continuity ledger" error={error} onRetry={retry} />;
  if (!ledger.shotIds.includes(shotId)) {
    return <p role="alert">{kind === 'film' ? 'This shot is not in the saved draft. Save the script, then reopen the ledger.' : 'This shot is no longer in the project plan.'}</p>;
  }
  const activeBindings = resolveShotBindings(ledger.bindings, ledger.shotIds, shotId);
  const active = new Map(activeBindings.map(binding => [binding.entityId, binding]));
  const chips = new Map(compileContinuity({ ...ledger, bindings: activeBindings }).map(chip => [chip.id, chip]));
  const shotNumber = ledger.shotIds.indexOf(shotId) + 1;
  const laterShots = ledger.shotIds.slice(shotNumber).map((id, index) => ({ id, number: shotNumber + index + 1 }));
  const entity = ledger.entities.find(row => row.id === editor?.id);

  if (editor?.kind === 'entity') {
    const affected = entity ? continuityAffectedShots(ledger.bindings, ledger.shotIds, entity.id) : [];
    return <ContinuityEntityEditor key={entity?.id ?? 'new'} initial={entity} allowUniverse={!entity && ledger.universeId}
      affectedShots={affected.map(id => ledger.shotIds.indexOf(id) + 1)}
      saving={saving} onCancel={() => setEditor(null)} onSubmit={(input, inUniverse) => mutate(
        () => saveContinuityEntity(entity?.scope ?? (inUniverse ? { kind: 'universe', id: ledger.universeId } : scope),
          entity?.id, input, silent),
        (current, saved) => ({ ...current, entities: [...current.entities.filter(row => row.id !== saved.id), saved] }),
      )} />;
  }

  return <div className="space-y-3">
    {state === 'error' && <ListLoadError what="the continuity ledger" error={error} onRetry={retry} />}
    <button type="button" className={continuityButton} disabled={saving} onClick={() => setEditor({ kind: 'entity' })}>Add continuity entity</button>
    <button type="button" className={`ml-2 ${continuityButton}`} aria-expanded={auditOpen}
      onClick={() => setAuditOpen(open => !open)}>Audit settings</button>
    {auditOpen && <ContinuityAuditSettings scope={scope} shotId={shotId} onChange={onChange} />}
    {handoff && <div className="flex flex-wrap gap-2 text-sm">
      <Link className="text-port-accent underline" to={continuityHandoffUrl('image', { ...scope, shotId })}>Open in Image Gen</Link>
      <Link className="text-port-accent underline" to={continuityHandoffUrl('video', { ...scope, shotId })}>Open in Video Gen</Link>
    </div>}
    {!bindable && (
      <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-port-text-muted">
        <span>{unbindableReason}</span>
        {unbindableAction && (
          <button type="button" className={continuityButton} onClick={unbindableAction.onClick}>{unbindableAction.label}</button>
        )}
      </div>
    )}
    <RangeIssues ledger={ledger} saving={saving} onRemove={bindable ? issue => clearBinding(issue.entityId, issue.shotId) : null} />
    <CoverageGaps ledger={ledger} saving={saving} onExtend={bindable ? extendBinding : null} />
    {ledger.entities.length === 0 && <p className="text-port-text-muted">No continuity entities in this project.</p>}
    {ledger.entities.map(item => {
      const bound = active.get(item.id);
      const inherited = bound && bound.shotId !== shotId;
      const direct = Boolean(bound && !inherited);
      const effective = { ...item, ...bound?.override };
      const localInput = {
        range: direct ? bound.range : shotOnly,
        fromSeconds: direct && item.type === 'state_transition' ? bound.fromSeconds : null,
        muted: bound?.muted ?? false,
        override: bound?.override ?? null,
      };
      const suggested = item.status === 'suggested';
      return <details key={item.id} className="space-y-3 rounded border border-port-border p-3">
        <summary className="cursor-pointer break-words">{item.name} · {CONTINUITY_TYPES[item.type]}
          {suggested && <span className="ml-2 text-port-warning">Suggested · not sent</span>}
          {bound && <span className="ml-2 text-port-text-muted">{bound.muted ? 'Muted' : inherited ? 'Inherited' : 'Attached'}</span>}
          {inherited && <span className="ml-1 text-port-text-muted">from {shotLabel(ledger.shotIds, bound.shotId)}</span>}
          {direct && bound.override && <span className="ml-1 text-port-text-muted">· exception for this shot</span>}
        </summary>
        {suggested && <p className="text-sm text-port-text-muted">A suggestion is kept apart from the accepted facts: it is not added to prompts or audits until you accept it.</p>}
        <ContinuityDetailsView details={effective} />
        {chips.has(item.id) && <details className="rounded border border-port-border p-2 text-sm">
          <summary className="cursor-pointer">Continuity prompt addition</summary>
          <pre className="whitespace-pre-wrap break-words">{chips.get(item.id).text}</pre>
        </details>}
        {localInput.fromSeconds != null && <p>Changes state {bound.fromSeconds}s into this shot</p>}
        {inherited && item.type === 'state_transition' && <p>State changed in {shotLabel(ledger.shotIds, bound.shotId)}</p>}
        <div className="flex flex-wrap gap-2">
          {suggested && <button type="button" className={continuityButton} disabled={saving} onClick={() => mutate(
            () => saveContinuityEntity(item.scope, item.id, { ...entityInput(item), status: 'accepted' }, silent),
            (current, saved) => ({ ...current, entities: current.entities.map(row => (row.id === saved.id ? saved : row)) }),
          )}>Accept suggestion</button>}
          <button type="button" className={continuityButton} disabled={saving}
            onClick={() => setEditor({ kind: 'entity', id: item.id })}>Edit entity</button>
          {bindable && <button type="button" className={continuityButton} disabled={saving}
            onClick={() => setEditor({ kind: 'binding', id: item.id })}>{direct ? 'Edit range' : 'Attach to shot'}</button>}
          {bindable && bound && <button type="button" className={continuityButton} disabled={saving}
            onClick={() => setBinding(item.id, { ...localInput, muted: !bound.muted })}>
            {bound.muted ? 'Unmute shot' : 'Mute shot'}
          </button>}
          {bindable && bound && <button type="button" className={continuityButton} disabled={saving}
            onClick={() => setEditor({ kind: 'override', id: item.id })}>Override shot</button>}
          {bindable && direct && <button type="button" className={continuityButton} disabled={saving}
            onClick={() => clearBinding(item.id)}>Remove binding</button>}
          <button type="button" className={continuityButton} disabled={saving}
            onClick={() => setEditor({ kind: 'delete', id: item.id })}>Delete entity</button>
        </div>
        {editor?.id === item.id && editor.kind === 'binding' && <BindingEditor entity={item} binding={direct ? bound : null}
          otherShots={laterShots} saving={saving} onCancel={() => setEditor(null)} onSave={input => setBinding(item.id, input)} />}
        {editor?.id === item.id && editor.kind === 'override' && <ContinuityEntityEditor initial={effective} override
          saving={saving} onCancel={() => setEditor(null)} onSubmit={override => setBinding(item.id, { ...localInput, override })} />}
        {editor?.id === item.id && editor.kind === 'delete' && <InlineConfirmRow
          question="Delete this entity and all its shot bindings?" confirmText="Delete" confirmDisabled={saving}
          onCancel={() => setEditor(null)} onConfirm={() => mutate(
            () => deleteContinuityEntity(item.scope, item.id, silent),
            current => ({ ...current, entities: current.entities.filter(row => row.id !== item.id),
              bindings: current.bindings.filter(row => row.entityId !== item.id) }),
          )} />}
      </details>;
    })}
  </div>;
}

/**
 * `draftId` names a Film shot's saved draft version. `bindable={false}` keeps the ledger readable
 * but offers no binding changes, with `unbindableReason` saying why (a provisional Film shot or
 * unsaved script edits).
 */
export default function ShotContinuityLedger({ kind, projectId, draftId, shotId, onChange, handoff = false, bindable = true, unbindableReason = '', unbindableAction = null }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={continuityButton} onClick={() => setOpen(true)}>Continuity ledger</button>
    {open && <Drawer open onClose={() => setOpen(false)} title="Continuity ledger" closeLabel="Close continuity ledger">
      <LedgerContents key={`${kind}/${projectId}/${draftId ?? ''}/${shotId}`} kind={kind} projectId={projectId} draftId={draftId} shotId={shotId}
        onChange={onChange} handoff={handoff} bindable={bindable} unbindableReason={unbindableReason} unbindableAction={unbindableAction} />
    </Drawer>}
  </>;
}
