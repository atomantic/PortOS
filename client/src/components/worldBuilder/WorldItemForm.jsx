import { useEffect, useRef, useState } from 'react';
import { DIMENSION_KEYS, DIMENSION_LABELS, DIMENSION_MAX_M } from '../../../../server/lib/catalog/catalogSurfaceMaps.js';
import { ImagePlus, Plus } from '../icons';
import FilePickerButton from '../ui/FilePickerButton';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea';
import FormField from '../ui/FormField';
import { inputCls, labelCls } from '../musicVideo/blender/blenderStyles.js';
import { readFileAsBase64, UPLOAD_IMAGE_ACCEPT, validateImageFile } from '../../lib/fileUpload';
import { listCatalogIngredients } from '../../services/apiCatalog';
import { addWorldConcept } from '../../services/apiWorldBuilder.js';
import ListLoadError from '../ui/ListLoadError';
import { useSocketResource } from '../../hooks/useSocketResource';
import useSwapFocus from '../../hooks/useSwapFocus';
import useAsyncAction from '../../hooks/useAsyncAction';

const field = `${inputCls} pointer-coarse:text-base`;
const maxImage = 24 * 1024 * 1024;

export function SizeFields({ value, onChange }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,5rem),1fr))] gap-2">
      {DIMENSION_KEYS.map((key) => (
        <FormField key={key} label={`${DIMENSION_LABELS[key]} (m)`} labelClassName={labelCls}>
          <input className={field} type="number" inputMode="decimal" min="0.000001" max={DIMENSION_MAX_M} step="any" value={value?.[key] ?? ''}
            // A browser refuses the form in silence when the wrong number is in a closed section.
            onInvalid={(e) => { const section = e.target.closest('details'); if (section) section.open = true; }}
            onChange={(e) => {
              const next = { ...value };
              if (e.target.value) next[key] = e.target.valueAsNumber;
              else delete next[key];
              onChange(Object.keys(next).length ? next : null);
            }} />
        </FormField>
      ))}
    </div>
  );
}

const SHOWN_ITEMS = 12;
const catalogEvents = ['catalog:primitive-changed'];

function ExistingItems({ type, linked, busy, onSelect }) {
  const [q, setQ] = useState('');
  // Items already in the world are left out below, so ask for that many more.
  const limit = Math.min(200, SHOWN_ITEMS + linked.size);
  const { data, error, refetch } = useSocketResource(({ signal }) => listCatalogIngredients({ type, q, limit, signal, silent: true }),
    { events: catalogEvents, resourceKey: `${type}:${q}:${limit}` });
  const results = data?.items.filter((item) => !linked.has(item.id)).slice(0, SHOWN_ITEMS);
  return (
    <div className="space-y-2">
      <FormField label="Search the catalog" labelClassName={labelCls}>
        <input type="search" className={field} value={q} onChange={(e) => setQ(e.target.value)} />
      </FormField>
      {error ? <ListLoadError what="items" error={error} onRetry={refetch} /> : !results ? <p>Looking…</p> : !results.length ? <p>No matches to add.</p> : (
        <ul className="divide-y divide-port-border">{results.map((item) => (
          <li key={item.id}>
            <button type="button" disabled={busy} className="min-h-11 w-full break-words text-left text-port-accent hover:underline"
              onClick={() => onSelect({ catalogId: item.id })}>{item.name}</button>
          </li>
        ))}</ul>
      )}
    </div>
  );
}

export function AddCard({ project, type, hint, draft, setDraft, linked, onSaved }) {
  const nameField = useRef(null);
  const [search, setSearch] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState(null);
  const { name = '', description = '', dimensions, file } = draft || {};
  const tooLong = isTextOverLimit(description, 2000);
  const opened = Boolean(draft);
  // Only a press on Add goes to the name: a form left open must not take the page there when its tab opens again.
  const pressed = useRef(false);
  const addButton = useSwapFocus(opened);
  useEffect(() => {
    if (opened && pressed.current) nameField.current?.focus();
    pressed.current = false;
  }, [opened]);
  const edit = (patch) => setDraft({ ...draft, ...patch });
  useEffect(() => {
    if (!file) { setPreview(null); return; }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const [add, busy] = useAsyncAction(async (existing) => {
    const input = existing || {
      type, name: name.trim(), description: description.trim(),
      ...(dimensions ? { dimensions } : {}), ...(file ? { dataBase64: await readFileAsBase64(file) } : {}),
    };
    const next = await addWorldConcept(project.id, input, { silent: true });
    onSaved(next);
    setError('');
    setSearch(false);
    setDraft({});
    nameField.current?.focus();
  });
  const choose = (picture) => {
    if (!picture || busy) return;
    const problem = validateImageFile(picture, maxImage);
    setError(problem || '');
    if (!problem) edit({ file: picture });
  };
  if (!draft) return (
    <button ref={addButton} type="button" aria-label={type === 'character' ? 'Add cast member' : `Add ${type}`} onClick={() => { pressed.current = true; setDraft({}); }}
      className="flex min-h-28 w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-port-accent/50 bg-port-card/50 p-4 text-center hover:border-port-accent">
      <span className="flex items-center gap-1 font-medium text-port-accent"><Plus size={18} aria-hidden="true" /> Add</span>
      <span className="text-sm text-port-text-muted">{hint}</span>
    </button>
  );
  return (
    <div className="min-w-0 space-y-2 rounded-xl border border-port-accent bg-port-card p-4 text-sm">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (!busy && name.trim() && !error && !tooLong) add(); }}
        onPaste={(e) => { if (e.clipboardData.files?.length) { e.preventDefault(); choose(e.clipboardData.files[0]); } }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
          if (e.repeat) e.preventDefault();
          else if (e.target.tagName === 'TEXTAREA' && !e.shiftKey) { e.preventDefault(); e.currentTarget.requestSubmit(); }
        }}>
        <FormField label="Name" labelClassName={labelCls}>
          <input ref={nameField} className={field} value={name} maxLength={120} readOnly={busy} required
            onChange={(e) => edit({ name: e.target.value })} />
        </FormField>
        <FormField label="What does it look like?" labelClassName={labelCls}>
          <LimitedTextarea autoSize className={field} value={description} rows={3} limit={2000} readOnly={busy} placeholder="One or two sentences"
            onChange={(e) => edit({ description: e.target.value })} />
        </FormField>
        <FormField label="Picture (optional)" labelClassName={labelCls} error={error}>
          <FilePickerButton accept={UPLOAD_IMAGE_ACCEPT} disabled={busy} onChange={(e) => choose(e.target.files[0])}
            onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); choose(e.dataTransfer.files[0]); }}
            className="flex min-h-20 flex-wrap items-center justify-center gap-2 rounded-lg border border-dashed border-port-border p-2 text-center text-port-text-muted hover:border-port-accent">
            {preview ? <img src={preview} alt="" className="h-24 max-w-full object-contain" /> : <ImagePlus size={18} aria-hidden="true" />}
            <span>{file ? 'Change picture' : 'Drop, paste or choose a picture'}</span>
          </FilePickerButton>
        </FormField>
        {(file || error) && <button type="button" disabled={busy} className="text-port-accent" onClick={() => { edit({ file: null }); setError(''); }}>Remove picture</button>}
        <details>
          <summary className="cursor-pointer py-2 text-port-text-muted">Real size in meters (optional)</summary>
          <fieldset disabled={busy} className="min-w-0"><SizeFields value={dimensions} onChange={(size) => edit({ dimensions: size })} /></fieldset>
        </details>
        <div className="flex flex-wrap gap-2">
          <button type="submit" className="port-btn port-btn-primary grow" disabled={busy || !name.trim() || tooLong || Boolean(error)}>{busy ? 'Adding…' : 'Add item'}</button>
          <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => { setError(''); setSearch(false); setDraft(null); }}>{name || description || file || dimensions ? 'Cancel' : 'Done'}</button>
        </div>
      </form>
      <details className="border-t border-port-border" open={search} onToggle={(e) => setSearch(e.currentTarget.open)}>
        <summary className="cursor-pointer py-2 text-port-accent">Use something you already have</summary>
        {search && <ExistingItems type={type} linked={linked} onSelect={add} busy={busy} />}
      </details>
    </div>
  );
}
