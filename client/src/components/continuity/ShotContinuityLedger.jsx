import { useCallback, useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { continuityHandoffUrl } from '../../lib/continuityHandoff.js';
import { compileContinuity, resolveShotBindings } from '../../../../server/lib/continuity/continuityBindings.js';
import useAsyncAction from '../../hooks/useAsyncAction.js';
import useListResource from '../../hooks/useListResource.js';
import {
  deleteContinuityEntity, getContinuityLedger, removeContinuityBinding, saveContinuityBinding, saveContinuityEntity,
} from '../../services/apiContinuity.js';
import ContinuityAuditSettings from './ContinuityAuditSettings.jsx';
import Drawer from '../Drawer.jsx';
import InlineConfirmRow from '../ui/InlineConfirmRow.jsx';
import ListLoadError from '../ui/ListLoadError.jsx';
import ContinuityEntityEditor, { CONTINUITY_TYPES, ContinuityDetailsView, continuityButton, continuityInput } from './ContinuityEntityEditor.jsx';

const silent = { silent: true };
const shotOnly = { kind: 'shot' };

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

function LedgerContents({ kind, projectId, shotId, onChange, handoff }) {
  const [editor, setEditor] = useState(null);
  const [auditOpen, setAuditOpen] = useState(false);
  const fetchLedger = useCallback(async () => [await getContinuityLedger({ kind, id: projectId }, silent)], [kind, projectId]);
  const { items, setItems, error, state, retry } = useListResource(fetchLedger, { retainOnRetry: true });
  const ledger = items[0];
  const scope = { kind, id: projectId };
  const [mutate, saving] = useAsyncAction(async (action, update) => {
    const result = await action();
    setItems(([current]) => [update(current, result)]);
    setEditor(null);
    onChange?.();
  });
  const setBinding = (entityId, input) => mutate(
    () => saveContinuityBinding(scope, shotId, entityId, input, silent),
    (current, binding) => ({ ...current, bindings: [
      ...current.bindings.filter(row => row.entityId !== entityId || row.shotId !== shotId), binding,
    ] }),
  );
  const clearBinding = (entityId) => mutate(
    () => removeContinuityBinding(scope, shotId, entityId, silent),
    current => ({ ...current, bindings: current.bindings.filter(row => row.entityId !== entityId || row.shotId !== shotId) }),
  );

  if (!ledger && state === 'loading') return <p role="status">Loading continuity ledger…</p>;
  if (!ledger) return <ListLoadError what="the continuity ledger" error={error} onRetry={retry} />;
  if (!ledger.shotIds.includes(shotId)) return <p role="alert">This shot is no longer in the project plan.</p>;
  const activeBindings = resolveShotBindings(ledger.bindings, ledger.shotIds, shotId);
  const active = new Map(activeBindings.map(binding => [binding.entityId, binding]));
  const chips = new Map(compileContinuity({ ...ledger, bindings: activeBindings }).map(chip => [chip.id, chip]));
  const shotNumber = ledger.shotIds.indexOf(shotId) + 1;
  const laterShots = ledger.shotIds.slice(shotNumber).map((id, index) => ({ id, number: shotNumber + index + 1 }));
  const entity = ledger.entities.find(row => row.id === editor?.id);

  if (editor?.kind === 'entity') {
    return <ContinuityEntityEditor key={entity?.id ?? 'new'} initial={entity} allowUniverse={!entity && ledger.universeId}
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
      return <details key={item.id} className="space-y-3 rounded border border-port-border p-3">
        <summary className="cursor-pointer break-words">{item.name} · {CONTINUITY_TYPES[item.type]}
          {bound && <span className="ml-2 text-port-text-muted">{bound.muted ? 'Muted' : inherited ? 'Inherited' : 'Attached'}</span>}
        </summary>
        <ContinuityDetailsView details={effective} />
        {chips.has(item.id) && <details className="rounded border border-port-border p-2 text-sm">
          <summary className="cursor-pointer">Continuity prompt addition</summary>
          <pre className="whitespace-pre-wrap break-words">{chips.get(item.id).text}</pre>
        </details>}
        {localInput.fromSeconds != null && <p>Starts {bound.fromSeconds}s into this shot</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={continuityButton} disabled={saving}
            onClick={() => setEditor({ kind: 'entity', id: item.id })}>Edit entity</button>
          <button type="button" className={continuityButton} disabled={saving}
            onClick={() => setEditor({ kind: 'binding', id: item.id })}>{direct ? 'Edit range' : 'Attach to shot'}</button>
          {bound && <button type="button" className={continuityButton} disabled={saving}
            onClick={() => setBinding(item.id, { ...localInput, muted: !bound.muted })}>
            {bound.muted ? 'Unmute shot' : 'Mute shot'}
          </button>}
          {bound && <button type="button" className={continuityButton} disabled={saving}
            onClick={() => setEditor({ kind: 'override', id: item.id })}>Override shot</button>}
          {direct && <button type="button" className={continuityButton} disabled={saving}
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

export default function ShotContinuityLedger({ kind, projectId, shotId, onChange, handoff = false }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={continuityButton} onClick={() => setOpen(true)}>Continuity ledger</button>
    {open && <Drawer open onClose={() => setOpen(false)} title="Continuity ledger" closeLabel="Close continuity ledger">
      <LedgerContents key={`${kind}/${projectId}/${shotId}`} kind={kind} projectId={projectId} shotId={shotId} onChange={onChange} handoff={handoff} />
    </Drawer>}
  </>;
}
