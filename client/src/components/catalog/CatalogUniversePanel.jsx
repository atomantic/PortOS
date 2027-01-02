import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { sortByLabel } from '../../lib/sortByLabel.js';
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useNavigate } from '../../lib/router/index.js';
import { Copy, Globe, Loader2 } from '../icons';
import { getCatalogUniverseContext, setCatalogUniverseOwner, forkCatalogIngredient, linkCatalogIngredient, unlinkCatalogIngredient } from '../../services/apiCatalog';
import { listUniverseNames } from '../../services/apiUniverseBuilder';
import { useSocketResource } from '../../hooks/useSocketResource';
import { ingredientPath } from '../../lib/creativeLibraries';
import { threadRefUrl } from '../../lib/threadRefKinds';
import ThreadRefChip from '../brain/ThreadRefChip';
import toast from '../ui/Toast';
import { uuidv4 } from '../../lib/uuid';
import { formatCount } from '../../lib/formatters';
import useMounted from '../../hooks/useMounted';
import CatalogForkSeedPicker from './CatalogForkSeedPicker';
import Modal from '../ui/Modal';
import { CATALOG_REDESIGN_FIELDS } from '../../../../server/lib/catalog/catalogRedesign.js';

const roleLabel = (role = '') => ({ owner: 'Owning universe', 'canon-character': 'Character canon', 'canon-place': 'Environment canon',
  'canon-object': 'Object canon', panel: 'Panel', seed: 'Seed entry', subject: 'Subject', concept: 'Concept', cast: 'Cast', set: 'Set', prop: 'Prop', reference: 'Reference', mentioned: 'Mentioned' }[role] || role.replaceAll('-', ' '));

// `seed` = { candidates, forms, ready, error, load } — the source's
// reference images a fork can start from. `redesign` = { fields, clear } — a
// redesign-assistant proposal to save onto the fork instead of the source.
const CONTEXT_EVENTS = ['catalog:primitive-changed'];

export default function CatalogUniversePanel({ ingredient, context, onContextChange, readOnly = false, forkBlocked = false, unsaved = false, seed = null, redesign = null }) {
  const fieldId = useId();
  const navigate = useNavigate();
  const mounted = useMounted();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const [usageError, setUsageError] = useState(false);
  const [usageRetry, setUsageRetry] = useState(0);
  const handledUsageRetry = useRef(0);
  const [universes, setUniverses] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const [target, setTarget] = useState('');
  const [forkName, setForkName] = useState(ingredient.name);
  const [forkFields, setForkFields] = useState({});
  const [seeds, setSeeds] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const operation = useRef(null);
  useEffect(() => {
    if (!open) return;
    let active = true;
    listUniverseNames({ silent: true }).then((data) => {
      if (!Array.isArray(data)) throw new Error('Invalid universe names response');
      if (active) { setUniverses(data); setLoadError(false); }
    }).catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [open]);
  const redesignFields = redesign?.fields || null;
  useEffect(() => {
    if (!redesignFields) return;
    setDetailsOpen(true);
    setOpen(true);
  }, [redesignFields]);
  const seedLoad = seed?.load;
  const seedReady = seed?.ready;
  useEffect(() => { if (open && seedLoad && !seedReady) seedLoad(); }, [open, seedLoad, seedReady]);
  // Ownership/usage reads follow catalog changes for this ingredient and
  // reconnects; no entry read unless usage is incomplete or a retry is asked.
  const { data: freshContext, error: contextError, refetch: refreshContext, updateData: updateContext } = useSocketResource(
    () => getCatalogUniverseContext(ingredient.id, { silent: true }),
    { events: CONTEXT_EVENTS, resourceKey: ingredient.id, immediate: false, matchesEvent: (payload) => payload?.ingredientId === ingredient.id },
  );
  useEffect(() => {
    if (!freshContext) return;
    setUsageError(false);
    onContextChange(freshContext);
  }, [freshContext, onContextChange]);
  useEffect(() => {
    if (!contextError) return;
    setUsageError(true);
    toast.error('Unable to refresh universe ownership and usage. Retry before changing it.');
  }, [contextError]);
  const applyContext = (updated) => { updateContext(updated); onContextChange(updated); };
  useEffect(() => {
    const retryRequested = handledUsageRetry.current !== usageRetry;
    handledUsageRetry.current = usageRetry;
    if (context?.usageComplete === false || retryRequested) refreshContext();
  }, [ingredient.id, context?.usageComplete, usageRetry, refreshContext]);

  const owner = context?.owner;
  const own = async () => {
    if (readOnly || busy || unsaved || !target) return;
    setBusy(true);
    const result = await setCatalogUniverseOwner(ingredient.id, target, { silent: true })
      .catch((err) => { toast.error(err.message || 'Could not set owning universe'); return null; });
    if (!mounted.current) return;
    setBusy(false);
    if (result) { applyContext(result); setTarget(''); setOpen(false); redesign?.clear?.(); toast.success('Owning universe set'); }
  };
  const forkTextOverLimit = Object.entries(CATALOG_REDESIGN_FIELDS[ingredient.type] || {}).some(([key, limit]) =>
    isTextOverLimit(forkFields[key] ?? redesignFields?.[key], limit));
  const fork = async () => {
    if (forkBlocked || busy || unsaved || !target || !forkName.trim() || forkTextOverLimit) return;
    const fields = { ...redesignFields, ...forkFields };
    const body = { universeId: target, name: forkName.trim(),
      ...(seeds.size ? { seedImages: [...seeds].sort() } : {}), ...(Object.keys(fields).length ? { fields } : {}) };
    const submission = JSON.stringify(body);
    if (operation.current?.submission !== submission) operation.current = { submission, key: uuidv4() };
    setBusy(true);
    const result = await forkCatalogIngredient(ingredient.id, { ...body, operationKey: operation.current.key }, { silent: true })
      .catch((err) => { toast.error(err.message || 'Could not create fork'); return null; });
    if (!mounted.current) return;
    setBusy(false);
    if (result) { redesign?.clear?.(); navigate(ingredientPath(result)); }
  };
  const addToCanon = async () => {
    if (!owner || busy || unsaved) return;
    setBusy(true);
    const role = ['character', 'place', 'object'].includes(ingredient.type) ? `canon-${ingredient.type}` : 'reference';
    const result = await linkCatalogIngredient(ingredient.id, { refKind: 'universe', refId: owner.refId, role }, { silent: true })
      .catch((err) => { toast.error(err.message || 'Could not add primitive to universe'); return null; });
    if (result) {
      const updated = await getCatalogUniverseContext(ingredient.id, { silent: true }).catch(() => null);
      if (updated && mounted.current) applyContext(updated);
    }
    if (mounted.current) setBusy(false);
  };
  const removeUse = async (ref) => {
    if (busy || unsaved || ref.derived || ref.retained) return;
    setBusy(true);
    const ok = await unlinkCatalogIngredient(ingredient.id, { refKind: ref.refKind, refId: ref.refId, role: ref.role }, { silent: true })
      .then(() => true).catch((error) => { toast.error(error.message || 'Could not remove membership'); return false; });
    if (ok) {
      const updated = await getCatalogUniverseContext(ingredient.id, { silent: true }).catch(() => null);
      if (updated && mounted.current) applyContext(updated);
    }
    if (mounted.current) setBusy(false);
  };
  const refs = (context?.refs || []).filter((ref) => ref.role !== 'owner');
  const closeFork = () => {
    if (busy) return;
    setOpen(false);
    setForkFields({});
    redesign?.clear?.();
  };
  const closeDetails = () => {
    if (busy) return;
    closeFork();
    setDetailsOpen(false);
  };
  const ownerSummary = owner ? owner.refName || owner.refId : context?.status === 'conflict' ? 'Conflicting owners' : 'Needs review';
  return (
    <>
    <button type="button" onClick={() => { setDetailsOpen(true); setOpen(true); }} aria-haspopup="dialog"
      disabled={forkBlocked} title="Create a new identity with modifications; keep the original unchanged"
      className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-port-accent px-3 py-2 text-sm text-port-accent hover:bg-port-accent/10 disabled:opacity-40">
      <Copy size={14} aria-hidden="true" /> Fork
    </button>
    <button type="button" onClick={() => setDetailsOpen(true)} aria-haspopup="dialog" aria-expanded={detailsOpen} aria-label={`Universe: ${ownerSummary}`} title={`Universe: ${ownerSummary}`}
      className="inline-flex min-h-11 w-11 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-port-border px-2 py-2 text-sm text-gray-300 hover:border-port-accent/40 hover:text-white sm:w-auto sm:max-w-56 sm:px-3">
      <Globe size={14} className="shrink-0" aria-hidden="true" />
      {context?.status === 'conflict' && <span className="text-port-warning sm:hidden" aria-hidden="true">!</span>}
      <span className={`hidden truncate sm:block ${context?.status === 'conflict' ? 'text-port-warning' : ''}`}>Universe: {ownerSummary}</span>
    </button>
    <Modal open={detailsOpen} onClose={closeDetails} usePortal ariaLabel="Universe ownership and usage" size="lg">
    <section className="rounded-lg border border-port-border bg-port-card p-4 space-y-3 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-white">Owning universe &amp; style</h2>
        <button type="button" onClick={closeDetails} disabled={busy} className="min-h-11 rounded border border-port-border px-3 py-2 text-sm text-gray-300 hover:text-white disabled:opacity-40">Close</button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 text-sm">
          <span className="font-semibold text-white">Owning universe</span>
          {owner ? <Link to={threadRefUrl('universe', owner.refId)} className="ml-2 text-port-accent hover:underline break-words">{owner.refName || owner.refId}</Link>
            : <span className={`ml-2 ${context?.status === 'conflict' ? 'text-port-warning' : 'text-port-text-muted'}`}>{context?.status === 'conflict' ? 'Conflicting owners — review required' : 'Ownership needs review'}</span>}
        </div>
        <button type="button" onClick={() => open ? closeFork() : setOpen(true)} aria-expanded={open} disabled={busy} className="min-h-11 rounded border border-port-border px-3 py-2 text-xs text-port-accent hover:bg-port-accent/10 disabled:opacity-40">{open ? 'Close fork controls' : owner || readOnly ? 'Fork / experiment with redesign…' : 'Resolve ownership / fork…'}</button>
      </div>
      {!owner && <p className="text-xs text-gray-400">Existing references are preserved. Select an owning universe explicitly to establish story and style context.</p>}
      {owner && !refs.some((ref) => ref.refKind === 'universe' && ref.refId === owner.refId) && !readOnly && <button type="button"
        onClick={addToCanon} disabled={busy || unsaved} className="min-h-11 rounded border border-port-border px-3 py-2 text-xs text-port-accent hover:bg-port-accent/10 disabled:opacity-40">Add to owning universe</button>}
      <details className="text-xs">
        <summary className="cursor-pointer text-gray-400">Usage ({formatCount(refs.length)})</summary>
        <div className="mt-2 flex flex-wrap items-center gap-2">
        {refs.length === 0 && <span className="text-gray-500">{context?.usageComplete === false ? 'Detailed usage pending' : 'No linked containers'}</span>}
        {refs.map((ref, index) => <ThreadRefChip key={`${ref.refKind}:${ref.refId}:${ref.role}:${index}`} kind={ref.refKind} id={ref.refId}
          label={`${ref.refName || ref.refId} · ${roleLabel(ref.role)}`} resolved={ref.resolved} reason={ref.reason}
          url={ref.resolved === false ? null : threadRefUrl(ref.refKind, ref.refId, { workKind: ref.refContext })} showKind
          onRemove={!readOnly && !busy && !unsaved && !ref.derived && !ref.retained && ref.role !== 'retained-owner' ? () => removeUse(ref) : null} />)}
        {refs.some((ref) => ref.derived && !ref.stored) &&<span className="text-gray-500">Story mentions are inferred; FableLoom and voice links use exact canon IDs.</span>}
        </div>
      </details>
      {usageError && <p role="alert" className="text-xs text-port-error">Detailed usage could not be loaded. <button type="button" onClick={() => setUsageRetry((value) => value + 1)} className="underline">Retry usage</button></p>}
      {open && <div className="border-t border-port-border pt-3 space-y-3">
        {forkBlocked && <p className="text-xs text-port-warning">Wait for the shared identity transition to complete before creating a fork.</p>}
        {unsaved && <p className="text-xs text-port-warning">Save your edits before changing ownership or creating a fork.</p>}
        {loadError ? <p role="alert" className="text-sm text-port-error">Could not load universes. Close and reopen to retry.</p> : universes === null ? <p className="text-xs text-gray-400">Loading universes…</p> : <>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-2xl">
            <div><label htmlFor={`${fieldId}-universe`} className="block text-xs text-gray-400 mb-1">Destination universe</label>
              <select id={`${fieldId}-universe`} value={target} onChange={(event) => setTarget(event.target.value)} disabled={busy}
                className="w-full rounded border border-port-border bg-port-bg px-2 py-2 text-sm text-white">
                <option value="">Choose a universe…</option>
                {sortByLabel(universes).map((universe) => <option key={universe.id} value={universe.id}>{universe.name}{universe.id === owner?.refId ? ' (same universe · redesign)' : ''}</option>)}
              </select></div>
            <div><label htmlFor={`${fieldId}-name`} className="block text-xs text-gray-400 mb-1">Fork name</label>
              <input id={`${fieldId}-name`} value={forkName} maxLength={200} onChange={(event) => setForkName(event.target.value)} disabled={busy}
                className="w-full rounded border border-port-border bg-port-bg px-2 py-2 text-sm text-white" /></div>
          </div>
          {redesignFields && <div className="flex flex-wrap items-center gap-2 rounded border border-port-accent/40 bg-port-accent/10 px-2 py-1.5 text-xs text-gray-300">
            <span>The fork gets the redesigned {Object.keys(redesignFields).map((key) => key.replace(/([A-Z])/g, ' $1').toLowerCase()).join(', ')}. {ingredient.name} keeps its own.</span>
            <button type="button" onClick={() => redesign?.clear?.()} disabled={busy} className="min-h-9 px-2 text-port-accent hover:underline">Leave out</button>
          </div>}
          {CATALOG_REDESIGN_FIELDS[ingredient.type] && <fieldset className="space-y-3" disabled={busy}>
            <legend className="text-sm font-semibold text-white">Modify the new {ingredient.type}</legend>
            <p className="text-xs text-gray-400">Edit the descriptions for your new version. The original stays unchanged. These edits do not generate images or call an AI provider.</p>
            {Object.entries(CATALOG_REDESIGN_FIELDS[ingredient.type]).map(([key, limit]) => <div key={key}>
              <label htmlFor={`${fieldId}-fork-${key}`} className="block text-xs capitalize text-gray-400 mb-1">{key.replace(/([A-Z])/g, ' $1').toLowerCase()}</label>
              <LimitedTextarea id={`${fieldId}-fork-${key}`} rows={3} limit={limit}
                value={forkFields[key] ?? redesignFields?.[key] ?? ingredient.payload?.[key] ?? ''}
                onChange={(event) => setForkFields((previous) => ({ ...previous, [key]: event.target.value }))}
                className="w-full rounded border border-port-border bg-port-bg px-2 py-2 text-sm text-white" />
            </div>)}
          </fieldset>}
          {seed && <CatalogForkSeedPicker candidates={seed.candidates} forms={seed.forms} selected={seeds} onChange={setSeeds} disabled={busy}
            loading={!seed.ready && !seed.error} error={seed.error || ''} onRetry={seed.load} />}
          <p className="text-xs text-gray-500">A fork gets a new identity and provenance. Production uses, character links, voice bindings and approvals stay with the original. Image files stay in the library when a reference is removed.</p>
          <div className="flex flex-wrap gap-2">
            {!owner && !readOnly && <button type="button" disabled={busy || unsaved || !target} onClick={own} className="px-3 py-2 text-xs rounded border border-port-accent text-port-accent disabled:opacity-40">Set owning universe</button>}
            <button type="button" disabled={forkBlocked || busy || unsaved || !target || !forkName.trim() || forkTextOverLimit} onClick={fork} className="port-studio-btn port-studio-btn-primary gap-1.5">
              {busy ? <Loader2 size={13} className="animate-spin" /> : <Copy size={13} />} Create fork
            </button>
            <button type="button" onClick={closeFork} disabled={busy} className="min-h-11 rounded border border-port-border px-3 text-sm text-gray-300 disabled:opacity-40">Cancel</button>
          </div>
        </>}
      </div>}
    </section>
    </Modal>
    </>
  );
}
