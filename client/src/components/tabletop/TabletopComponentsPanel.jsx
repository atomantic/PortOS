/**
 * Game components: filter by kind, add by hand, from a deck or with AI, render art, edit text/size/quantity, mark card backs and curate draft → approved.
 *
 * The open editor lives in `?component=<id>` so a component deep-links and
 * Back closes it. Each grid slot is an `EntryThumbSlot`: it follows the
 * component's in-flight render job live and settles when the server-side hook
 * files the image, so nothing here polls. Render responses stamp the queued
 * job onto local state, mirroring what the server wrote.
 */

import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, LayoutGrid, PencilLine, Plus, Trash2, X } from '../icons';
import EntryThumbSlot from '../universe/EntryThumbSlot';
import MediaPreview from '../media/MediaPreview';
import { normalizeImage } from '../media/normalize';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import Pill from '../ui/Pill';
import toast from '../ui/Toast';
import TabletopComponentsGallery, {
  TABLETOP_GALLERY_DENSITIES, primaryComponentImageRef,
} from './TabletopComponentsGallery.jsx';
import TabletopWriterPanel from './TabletopWriterPanel.jsx';
import TabletopDeckImport from './TabletopDeckImport.jsx';
import useBaselineDraft from '../../hooks/useBaselineDraft';
import useHydratedPreviewRoute from '../../hooks/useHydratedPreviewRoute';
import useMounted from '../../hooks/useMounted';
import useUrlParams from '../../hooks/useUrlParams';
import { safeReadStorage, safeWriteStorage } from '../../lib/safeStorage';
import {
  TABLETOP_COMPONENT_KIND, TABLETOP_COMPONENT_KINDS, TABLETOP_ITEM_STATUS, TABLETOP_LIMITS,
  TABLETOP_SIZE_MM_MAX, TABLETOP_SIZE_MM_MIN, composeTabletopRenderPrompt, tabletopComponentInFlightJobId,
  tabletopComponentSizeMm, tabletopKindLabel, tabletopKindPluralLabel,
} from '../../lib/tabletop.js';
import {
  addTabletopComponents, deleteTabletopComponent, renderTabletopComponents, updateTabletopComponent,
} from '../../services/apiTabletop.js';

const silent = { silent: true };
const INPUT = 'w-full min-h-[44px] rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white';
const FILTERS = ['all', ...TABLETOP_COMPONENT_KINDS];
const GALLERY_VIEW_KEY = 'portos:tabletopComponentsGalleryView';
const GALLERY_DENSITY_KEY = 'portos:tabletopComponentsGalleryDensity';

function readInitialDensity() {
  const saved = safeReadStorage(GALLERY_DENSITY_KEY);
  return TABLETOP_GALLERY_DENSITIES.some((d) => d.id === saved) ? saved : 'medium';
}

export default function TabletopComponentsPanel({ game, setGame, mutate, onDirtyChange, discardPrompt, guardBlocked = false, writer }) {
  const [params, updateParams] = useUrlParams();
  const kindParam = params.get('kind');
  const filter = FILTERS.includes(kindParam) ? kindParam : 'all';
  const openId = params.get('component');
  const [galleryView, setGalleryView] = useState(() => safeReadStorage(GALLERY_VIEW_KEY) === '1');
  // A `?component=<id>` deep link always opens the editor, even when gallery mode is saved.
  const showingGallery = galleryView && !openId;
  const [densityId, setDensityId] = useState(readInitialDensity);
  const density = TABLETOP_GALLERY_DENSITIES.find((d) => d.id === densityId) || TABLETOP_GALLERY_DENSITIES[1];
  const [newKind, setNewKind] = useState('card');
  const [newName, setNewName] = useState('');
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(false);
  const mounted = useMounted();
  const [rendering, setRendering] = useState(false);

  // Entering gallery from an open editor first has to close it, which the unsaved-changes guard may park behind
  // a discard prompt. Commit the mode (and its storage write) only once the editor actually closed.
  const [pendingGallery, setPendingGallery] = useState(false);
  const sawGuardBlockRef = useRef(false);

  const setGalleryMode = useCallback((next) => {
    if (next && openId) {
      sawGuardBlockRef.current = false;
      setPendingGallery(true);
      updateParams({ component: null });
      return;
    }
    setPendingGallery(false);
    setGalleryView(next);
    safeWriteStorage(GALLERY_VIEW_KEY, next ? '1' : '0');
  }, [openId, updateParams]);

  useEffect(() => {
    if (!pendingGallery) return;
    if (!openId) {
      setPendingGallery(false);
      setGalleryView(true);
      safeWriteStorage(GALLERY_VIEW_KEY, '1');
    } else if (guardBlocked) {
      sawGuardBlockRef.current = true;
    } else if (sawGuardBlockRef.current) {
      // "Keep editing": the parked navigation was cancelled and the editor is still open.
      setPendingGallery(false);
    }
  }, [pendingGallery, openId, guardBlocked]);

  const handleDensityChange = useCallback((id) => {
    setDensityId(id);
    safeWriteStorage(GALLERY_DENSITY_KEY, id);
  }, []);

  const visible = useMemo(
    () => (filter === 'all' ? game.components : game.components.filter((c) => c.kind === filter)),
    [game.components, filter],
  );
  const galleryEntries = useMemo(() => visible.flatMap((component) => {
    const filename = primaryComponentImageRef(component);
    if (!filename) return [];
    const composed = composeTabletopRenderPrompt(game, component);
    // Keyed per component: components can share an artwork filename (clones, shared backs).
    const key = `tabletop:${component.id}:${filename}`;
    return [{
      component,
      filename,
      key,
      item: { ...normalizeImage({
        filename,
        prompt: composed.prompt,
        negativePrompt: composed.negativePrompt || null,
      }), key },
    }];
  }), [visible, game]);
  const previewItems = useMemo(() => galleryEntries.map((entry) => entry.item), [galleryEntries]);
  const [preview, setPreview] = useHydratedPreviewRoute(previewItems);
  const previewComponent = useMemo(() => {
    if (!preview) return null;
    const entry = galleryEntries.find((e) => e.key === preview.key)
      || galleryEntries.find((e) => e.filename === preview.filename);
    return entry?.component || null;
  }, [galleryEntries, preview]);
  const openGalleryPreview = useCallback((component, filename) => {
    const entry = galleryEntries.find((e) => e.component.id === component.id && e.filename === filename);
    if (entry) setPreview(entry.item);
  }, [galleryEntries, setPreview]);
  const editFromPreview = useCallback((componentId) => {
    setGalleryView(false);
    safeWriteStorage(GALLERY_VIEW_KEY, '0');
    updateParams({ preview: null, item: null, component: componentId });
  }, [updateParams]);
  const groups = useMemo(() => {
    const map = new Map();
    for (const c of visible) {
      const key = `${tabletopKindLabel(c.kind, game.format)}${c.group ? ` · ${c.group}` : ''}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(c);
    }
    return [...map.entries()];
  }, [visible, game.format]);
  const open = openId ? game.components.find((c) => c.id === openId) || null : null;
  const missingArtIds = visible
    .filter((c) => c.prompt && !c.imageRefs.length && !tabletopComponentInFlightJobId(c))
    .map((c) => c.id);
  const missingArt = missingArtIds.length;

  const patchLocal = (componentId, patch) => setGame((prev) => (prev ? {
    ...prev,
    components: prev.components.map((c) => (c.id === componentId ? { ...c, ...patch(c) } : c)),
  } : prev));

  const stampJobs = (result) => {
    const byId = new Map(result.jobs.map((j) => [j.componentId, j.jobId]));
    setGame((prev) => (prev ? {
      ...prev,
      components: prev.components.map((c) => {
        const jobId = byId.get(c.id);
        if (!jobId) return c;
        // A completion that already landed for this job (the slot's live
        // subscription can beat this response) keeps its finished record.
        if (c.render?.jobId === jobId && c.render.status === 'completed') return c;
        return { ...c, render: { jobId, status: 'queued', mode: result.mode, error: null } };
      }),
    } : prev));
  };

  const render = async (body) => {
    setRendering(true);
    const result = await renderTabletopComponents(game.id, body, silent).catch((err) => { toast.error(err.message); return null; });
    setRendering(false);
    if (!result) return;
    stampJobs(result);
    toast.success(`${result.jobs.length} render${result.jobs.length === 1 ? '' : 's'} queued`);
  };

  const addOne = async (event) => {
    event.preventDefault();
    if (addingRef.current || !newName.trim()) return;
    addingRef.current = true;
    setAdding(true);
    const submitted = newName;
    try {
      const next = await mutate(() => addTabletopComponents(game.id, [{ kind: newKind, name: newName.trim() }], silent));
      if (next) {
        setNewName((current) => (current === submitted ? '' : current));
        updateParams({ component: next.components.at(-1).id });
      }
    } finally {
      addingRef.current = false;
      if (mounted.current) setAdding(false);
    }
  };

  const addProposals = async (components) => Boolean(await mutate(
    () => addTabletopComponents(game.id, components, silent),
    `${components.length} component${components.length === 1 ? '' : 's'} added as drafts`,
  ));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter components by kind">
          {FILTERS.map((kind) => {
            const count = kind === 'all' ? game.components.length : game.components.filter((c) => c.kind === kind).length;
            return (
              <button
                key={kind}
                type="button"
                aria-pressed={filter === kind}
                onClick={() => updateParams({ kind: kind === 'all' ? null : kind })}
                className={`inline-flex min-h-[44px] items-center rounded-lg border px-3 text-sm ${filter === kind ? 'border-port-accent bg-port-accent/10 text-port-text' : 'border-port-border text-gray-300 hover:text-white'}`}
              >
                {kind === 'all' ? 'All' : tabletopKindPluralLabel(kind, game.format)} <span className="ml-1.5 text-xs text-gray-500">{count}</span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {showingGallery ? (
            <div role="group" aria-label="Grid density" className="inline-flex items-center overflow-hidden rounded-lg border border-port-border">
              {TABLETOP_GALLERY_DENSITIES.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  aria-pressed={densityId === d.id}
                  onClick={() => handleDensityChange(d.id)}
                  title={d.title}
                  className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center px-2.5 text-xs font-medium transition-colors ${
                    densityId === d.id
                      ? 'bg-port-accent/20 text-port-accent'
                      : 'text-gray-400 hover:bg-port-border/50 hover:text-white'
                  }`}
                >
                  {d.label}
                </button>
              ))}
            </div>
          ) : null}
          <button
            type="button"
            aria-pressed={showingGallery}
            onClick={() => setGalleryMode(!showingGallery)}
            title={showingGallery ? 'Show component forms and metadata' : 'Hide metadata and show full-bleed art gallery'}
            className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border px-3 text-sm ${
              showingGallery
                ? 'border-port-accent bg-port-accent/20 text-port-accent'
                : 'border-port-border text-gray-300 hover:border-port-accent hover:text-white'
            }`}
          >
            <LayoutGrid className="h-4 w-4" aria-hidden="true" /> Gallery
          </button>
        </div>
      </div>

      {showingGallery ? (
        <TabletopComponentsGallery
          game={game}
          entries={galleryEntries}
          density={density}
          filter={filter}
          onPreview={openGalleryPreview}
          onExitGallery={() => setGalleryMode(false)}
        />
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <form onSubmit={addOne} className="space-y-2 rounded-xl border border-port-border bg-port-card p-4">
              <h2 className="text-sm font-medium text-white">Add a component</h2>
              <div className="flex flex-wrap gap-2">
                <label htmlFor="tabletop-new-kind" className="sr-only">Kind</label>
                <select id="tabletop-new-kind" value={newKind} onChange={(e) => setNewKind(e.target.value)} className={`${INPUT} w-auto`}>
                  {TABLETOP_COMPONENT_KINDS.map((k) => <option key={k} value={k}>{tabletopKindLabel(k, game.format)}</option>)}
                </select>
                <label htmlFor="tabletop-new-component" className="sr-only">Name</label>
                <input
                  id="tabletop-new-component"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  maxLength={TABLETOP_LIMITS.COMPONENT_NAME_MAX}
                  placeholder="Storm Surge"
                  className={`${INPUT} min-w-0 flex-1`}
                />
                <button
                  type="submit"
                  disabled={!newName.trim() || adding}
                  className="port-btn port-btn-primary min-h-[44px] gap-2"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" /> {adding ? 'Adding…' : 'Add'}
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-2 border-t border-port-border pt-3">
                <button
                  type="button"
                  onClick={() => render({ onlyMissing: true, componentIds: missingArtIds })}
                  disabled={rendering || missingArt === 0}
                  className="inline-flex min-h-[44px] items-center rounded-lg border border-port-border px-3 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
                >
                  {rendering ? 'Queueing…' : `Render missing art (${missingArt})`}
                </button>
                <span className="text-xs text-gray-500">Only components with an art prompt can render.</span>
              </div>
              <TabletopDeckImport game={game} mutate={mutate} />
            </form>
            <TabletopWriterPanel
              writer={writer}
              game={game}
              target="components"
              kind={filter === 'all' ? null : filter}
              placeholder="Draft the 18 event cards for the storm deck: a mix of hazards and lucky breaks, each with a one-line effect."
              onAdd={addProposals}
            />
          </div>

          {discardPrompt}
          {open ? (
            <ComponentEditor
              key={open.id}
              game={game}
              component={open}
              mutate={mutate}
              onDirtyChange={onDirtyChange}
              onClose={() => updateParams({ component: null })}
              onRender={() => render({ componentIds: [open.id] })}
              rendering={rendering}
            />
          ) : null}

          {groups.length ? groups.map(([label, components]) => (
            <section key={label} aria-label={label}>
              <h2 className="mb-2 text-sm font-medium text-white">
                {label} <span className="text-xs font-normal text-gray-400">{components.length}</span>
              </h2>
              <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6">
                {components.map((c) => {
                  const { widthMm, heightMm } = tabletopComponentSizeMm(c);
                  return (
                    <li key={c.id} className="flex min-w-0 flex-col items-center gap-1.5 rounded-lg border border-port-border bg-port-card p-2">
                      <EntryThumbSlot
                        size="xl"
                        fluid
                        aspectRatio={{ width: widthMm, height: heightMm }}
                        rounded={false}
                        inFlightJobId={tabletopComponentInFlightJobId(c)}
                        imageRefs={c.imageRefs}
                        primaryImageRef={c.primaryImageRef}
                        onRender={() => (c.prompt ? render({ componentIds: [c.id] }) : updateParams({ component: c.id }))}
                        onPreview={() => updateParams({ component: c.id })}
                        onComplete={(filename) => {
                          if (!filename) return;
                          patchLocal(c.id, (prev) => ({
                            imageRefs: [...prev.imageRefs.filter((f) => f !== filename), filename],
                            primaryImageRef: filename,
                            // A new image needs a new review (mirrors `attachComponentRender`).
                            status: prev.primaryImageRef === filename ? prev.status : TABLETOP_ITEM_STATUS.DRAFT,
                            render: { ...prev.render, status: 'completed' },
                          }));
                        }}
                        onTerminalStatus={(status, error) => patchLocal(c.id, (prev) => ({ render: { ...prev.render, status, error: error || null } }))}
                        canRender={!rendering}
                        disabledHint="A render is being queued"
                        emptyIcon={c.prompt ? undefined : PencilLine}
                        emptyHint={c.prompt ? `Render ${c.name}` : `Write an art prompt for ${c.name}`}
                        alt={c.name}
                      />
                      <button
                        type="button"
                        onClick={() => updateParams({ component: c.id })}
                        className="w-full min-h-[44px] rounded px-1 text-left text-xs text-gray-200 hover:bg-port-bg"
                      >
                        <span className="block truncate font-medium">{c.name}</span>
                        <span className="flex flex-wrap items-center gap-1 text-gray-500">
                          ×{c.quantity}
                          {c.status === TABLETOP_ITEM_STATUS.APPROVED
                            ? <Pill tone="success" size="sm" icon={Check}>Approved</Pill>
                            : <Pill tone="muted" size="sm">Draft</Pill>}
                          {c.cardBack ? <Pill tone="accent" size="sm">Back</Pill> : null}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )) : (
            <div className="rounded-xl border border-dashed border-port-border py-12 text-center text-sm text-gray-500">
              No components{filter === 'all' ? '' : ` of this kind`} yet — add one or draft some with AI.
            </div>
          )}
        </>
      )}

      <MediaPreview
        preview={preview}
        setPreview={setPreview}
        items={previewItems}
        pageActions={previewComponent ? (
          <div className="space-y-2 border-b border-port-border pb-3">
            <div className="font-medium text-white break-words">{previewComponent.name}</div>
            <div className="flex flex-wrap items-center gap-1.5 text-gray-400">
              <span>{tabletopKindLabel(previewComponent.kind, game.format)}</span>
              {previewComponent.group ? <span>· {previewComponent.group}</span> : null}
              <span>· ×{previewComponent.quantity}</span>
              {previewComponent.status === TABLETOP_ITEM_STATUS.APPROVED
                ? <Pill tone="success" size="sm" icon={Check}>Approved</Pill>
                : <Pill tone="muted" size="sm">Draft</Pill>}
              {previewComponent.cardBack ? <Pill tone="accent" size="sm">Back</Pill> : null}
            </div>
            <button
              type="button"
              onClick={() => editFromPreview(previewComponent.id)}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-port-border px-3 text-xs text-gray-200 hover:border-port-accent hover:text-white"
            >
              <PencilLine className="h-3.5 w-3.5" aria-hidden="true" /> Edit component
            </button>
          </div>
        ) : null}
      />
    </div>
  );
}

function draftFromComponent(component) {
  const size = tabletopComponentSizeMm(component);
  return {
    kind: component.kind,
    name: component.name,
    group: component.group,
    quantity: component.quantity,
    widthMm: size.widthMm,
    heightMm: size.heightMm,
    text: component.text,
    prompt: component.prompt,
    notes: component.notes,
    cardBack: component.cardBack,
  };
}

function ComponentEditor({ game, component, mutate, onClose, onRender, rendering, onDirtyChange }) {
  const baseline = draftFromComponent(component);
  const [draft, setDraft] = useBaselineDraft(baseline);
  // Renders read the saved record, so unsaved edits gate Save and Render.
  const dirty = Object.keys(baseline).some((key) => String(draft[key]) !== String(baseline[key]));
  useEffect(() => {
    onDirtyChange?.(`component:${component.id}`, dirty);
    return () => onDirtyChange?.(`component:${component.id}`, false);
  }, [component.id, dirty, onDirtyChange]);
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const set = (key) => (e) => setDraft((d) => ({ ...d, [key]: e.target.value }));
  const idp = `tabletop-cmp-${component.id}`;
  const sizeOk = [draft.widthMm, draft.heightMm].every((v) => Number(v) >= TABLETOP_SIZE_MM_MIN && Number(v) <= TABLETOP_SIZE_MM_MAX);
  const quantityOk = Number.isInteger(Number(draft.quantity)) && Number(draft.quantity) >= 1 && Number(draft.quantity) <= TABLETOP_LIMITS.COMPONENT_QUANTITY_MAX;

  const overLimit = isTextOverLimit(draft.text, TABLETOP_LIMITS.COMPONENT_TEXT_MAX)
    || isTextOverLimit(draft.prompt, TABLETOP_LIMITS.COMPONENT_PROMPT_MAX)
    || isTextOverLimit(draft.notes, TABLETOP_LIMITS.COMPONENT_NOTES_MAX);
  const save = async (event) => {
    event.preventDefault();
    if (!dirty || !draft.name.trim() || !sizeOk || !quantityOk || overLimit) return;
    setSaving(true);
    const submitted = draft;
    const next = await mutate(() => updateTabletopComponent(game.id, component.id, {
      kind: draft.kind,
      name: draft.name.trim(),
      group: draft.group,
      quantity: Number(draft.quantity),
      size: { widthMm: Number(draft.widthMm), heightMm: Number(draft.heightMm) },
      text: draft.text,
      prompt: draft.prompt,
      notes: draft.notes,
      cardBack: draft.kind === TABLETOP_COMPONENT_KIND.CARD && draft.cardBack,
    }, silent), 'Component saved');
    setSaving(false);
    const saved = next?.components.find((c) => c.id === component.id);
    // Adopt the server's normalized values, unless the user kept typing mid-save.
    if (saved) setDraft((d) => (d === submitted ? draftFromComponent(saved) : d));
  };

  const approved = component.status === TABLETOP_ITEM_STATUS.APPROVED;

  return (
    <form onSubmit={save} className="space-y-3 rounded-xl border border-port-accent/40 bg-port-card p-4" aria-label={`Edit ${component.name}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="font-semibold text-white break-words">{component.name}</h2>
          {/* Rules-spec card rules and fills reference this id. */}
          <div className="font-mono text-xs text-gray-500 break-all">id {component.id}</div>
        </div>
        <button type="button" onClick={onClose} aria-label="Close editor" className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-gray-400 hover:bg-port-bg hover:text-white">
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <label htmlFor={`${idp}-kind`} className="mb-1 block text-xs text-gray-400">Kind</label>
          <select id={`${idp}-kind`} value={draft.kind} onChange={set('kind')} className={INPUT}>
            {TABLETOP_COMPONENT_KINDS.map((k) => <option key={k} value={k}>{tabletopKindLabel(k, game.format)}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor={`${idp}-name`} className="mb-1 block text-xs text-gray-400">Name</label>
          <input id={`${idp}-name`} value={draft.name} onChange={set('name')} maxLength={TABLETOP_LIMITS.COMPONENT_NAME_MAX} className={INPUT} />
        </div>
        <div>
          <label htmlFor={`${idp}-group`} className="mb-1 block text-xs text-gray-400">Deck or set</label>
          <input id={`${idp}-group`} value={draft.group} onChange={set('group')} maxLength={TABLETOP_LIMITS.COMPONENT_GROUP_MAX} placeholder="Event deck" className={INPUT} />
        </div>
        <div>
          <label htmlFor={`${idp}-qty`} className="mb-1 block text-xs text-gray-400">Copies in the box</label>
          <input id={`${idp}-qty`} type="number" min={1} max={TABLETOP_LIMITS.COMPONENT_QUANTITY_MAX} value={draft.quantity} onChange={set('quantity')} className={INPUT} />
        </div>
        <div>
          <label htmlFor={`${idp}-w`} className="mb-1 block text-xs text-gray-400">Width (mm)</label>
          <input id={`${idp}-w`} type="number" min={TABLETOP_SIZE_MM_MIN} max={TABLETOP_SIZE_MM_MAX} value={draft.widthMm} onChange={set('widthMm')} className={INPUT} />
        </div>
        <div>
          <label htmlFor={`${idp}-h`} className="mb-1 block text-xs text-gray-400">Height (mm)</label>
          <input id={`${idp}-h`} type="number" min={TABLETOP_SIZE_MM_MIN} max={TABLETOP_SIZE_MM_MAX} value={draft.heightMm} onChange={set('heightMm')} className={INPUT} />
        </div>
      </div>
      {draft.kind === TABLETOP_COMPONENT_KIND.CARD ? (
        <label htmlFor={`${idp}-back`} className="inline-flex min-h-[44px] items-center gap-2 text-sm text-gray-300">
          <input
            id={`${idp}-back`}
            type="checkbox"
            checked={draft.cardBack}
            onChange={(e) => setDraft((d) => ({ ...d, cardBack: e.target.checked }))}
            className="h-5 w-5"
          />
          This is the card back for {draft.group.trim() ? `the “${draft.group.trim()}” cards` : 'every card without its own back'} — prints on the reverse, never dealt
        </label>
      ) : null}
      {!sizeOk || !quantityOk || overLimit ? (
        <p className="text-xs text-port-error">
          {!sizeOk ? `Size must be ${TABLETOP_SIZE_MM_MIN}–${TABLETOP_SIZE_MM_MAX}mm. ` : ''}
          {!quantityOk ? `Copies must be a whole number from 1 to ${TABLETOP_LIMITS.COMPONENT_QUANTITY_MAX}.` : ''}
        </p>
      ) : null}
      <div>
        <label htmlFor={`${idp}-text`} className="mb-1 block text-xs text-gray-400">Printed text (rules, flavor, labels) — laid out by the print sheet, not baked into the art</label>
        <LimitedTextarea id={`${idp}-text`} value={draft.text} onChange={set('text')} limit={TABLETOP_LIMITS.COMPONENT_TEXT_MAX} rows={3} className={INPUT} />
      </div>
      <div>
        <label htmlFor={`${idp}-prompt`} className="mb-1 block text-xs text-gray-400">Art prompt — the image subject only</label>
        <LimitedTextarea id={`${idp}-prompt`} value={draft.prompt} onChange={set('prompt')} limit={TABLETOP_LIMITS.COMPONENT_PROMPT_MAX} rows={3} className={INPUT} />
      </div>
      <div>
        <label htmlFor={`${idp}-notes`} className="mb-1 block text-xs text-gray-400">Design notes (not printed)</label>
        <LimitedTextarea id={`${idp}-notes`} value={draft.notes} onChange={set('notes')} limit={TABLETOP_LIMITS.COMPONENT_NOTES_MAX} rows={2} className={INPUT} />
      </div>
      {component.render?.status === 'failed' ? (
        <p className="text-xs text-port-error">Last render failed{component.render.error ? `: ${component.render.error}` : ''}.</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={saving || !dirty || !draft.name.trim() || !sizeOk || !quantityOk || overLimit}
          className="port-btn port-btn-primary min-h-[44px]"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          onClick={onRender}
          disabled={dirty || saving || rendering || !component.prompt || Boolean(tabletopComponentInFlightJobId(component))}
          title={dirty || saving ? 'Save your changes first' : component.prompt ? undefined : 'Save an art prompt first'}
          className="inline-flex min-h-[44px] items-center rounded-lg border border-port-border px-3 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
        >
          {component.imageRefs.length ? 'Re-render art' : 'Render art'}
        </button>
        <button
          type="button"
          onClick={() => mutate(() => updateTabletopComponent(game.id, component.id, {
            status: approved ? TABLETOP_ITEM_STATUS.DRAFT : TABLETOP_ITEM_STATUS.APPROVED,
          }, silent))}
          className={`inline-flex min-h-[44px] items-center gap-2 rounded-lg border px-3 text-sm ${approved ? 'border-port-success/40 text-port-success' : 'border-port-border text-gray-300 hover:text-white'}`}
        >
          <Check className="h-4 w-4" aria-hidden="true" /> {approved ? 'Approved — mark draft' : 'Approve'}
        </button>
        {confirmingDelete ? (
          <InlineConfirmRow
            question={`Delete ${component.name}?`}
            onConfirm={async () => {
              const next = await mutate(() => deleteTabletopComponent(game.id, component.id, silent), 'Component deleted');
              if (next) onClose();
            }}
            onCancel={() => setConfirmingDelete(false)}
          />
        ) : (
          <button
            type="button"
            onClick={() => setConfirmingDelete(true)}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-port-border px-3 text-sm text-gray-300 hover:border-port-error hover:text-port-error"
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" /> Delete
          </button>
        )}
      </div>
    </form>
  );
}
