import { useCallback, useEffect, useRef, useState } from 'react';
import { subjectSampleWords } from '../../../../server/lib/moodBoardStyleContext.js';
import { getMoodBoard } from '../../services/apiMoodBoard.js';
import { moodBoardItemSrc } from '../../lib/moodBoardItemSrc.js';
import useListResource from '../../hooks/useListResource.js';
import { PRODUCTION_DIRECTION_MAX, PRODUCTION_SUBJECT_MAX, PRODUCTION_TYPES } from '../../../../server/lib/creative/commissionProduction.js';
import { libraryForType, ingredientPath } from '../../lib/creativeLibraries.js';
import { formatCount } from '../../lib/formatters.js';
import { Link } from '../../lib/router/index.js';
import useCatalogCards from '../../hooks/useCatalogCards.js';
import IngredientPicker from '../IngredientPicker.jsx';
import MediaImage from '../MediaImage';
import ListLoadError from '../ui/ListLoadError.jsx';
import { Box, Check, Eye, Images, Mountain, Palette, Plus, Trash2, UserRound } from '../icons';
import { inputCls, productionCounts } from './commissionForm.js';

const EMPTY = [];
const placeholders = { character: 'Role, appearance or costume', place: 'Setting, era or atmosphere', object: 'Purpose, shape or material' };

export function BoardSamples({ id, subject = false, sheet = false }) {
  const [open, setOpen] = useState(false);
  const load = useCallback(async () => {
    const board = await getMoodBoard(id, { silent: true });
    return board.items.flatMap(item => {
      const words = subjectSampleWords(item);
      const src = item.type === 'image' && moodBoardItemSrc(item);
      const image = src && /^\/data\/(images|image-refs)\/[^/]+$/.test(src) ? src : null;
      return words || image ? [{ id: item.id, words, image }] : [];
    });
  }, [id]);
  const { items, state, error, retry } = useListResource(load, { enabled: open });
  const preview = useRef(null);
  useEffect(() => {
    if (open && state === 'ready') preview.current.scrollIntoView?.({ block: 'nearest' });
  }, [open, state]);
  const pins = subject && !sheet ? items.filter(pin => pin.words) : items;
  return (
    <div ref={preview} className="min-w-0 scroll-mb-20 space-y-2 text-xs text-port-text-muted">
      <button type="button" className="inline-flex min-h-7 items-center gap-1 text-port-accent-text hover:underline pointer-coarse:min-h-11" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Eye size={14} aria-hidden="true" />
        {open ? 'Hide' : 'Preview'} {subject ? 'sample pins' : 'board'}
      </button>
      {open && state === 'loading' && <p>Loading pins…</p>}
      {open && error && <ListLoadError what="the board" error={error} onRetry={retry} />}
      {open && state === 'ready' && (!pins.length
        ? <p className="text-port-warning">{items.length ? 'Enable a sheet to use pins without captions.' : 'No local images or notes to preview.'}</p>
        : <>
          <ul className="flex flex-wrap gap-2">
            {pins.slice(0, 3).map(pin => (
              <li key={pin.id} className="flex min-w-32 flex-1 items-center gap-2 rounded-md border border-port-border p-2">
                {pin.image && <MediaImage thumbnail loading="lazy" src={pin.image} alt="Board pin" className="size-14 shrink-0 rounded object-cover" />}
                <span className="line-clamp-3 break-words">{pin.words || 'Image only'}</span>
              </li>
            ))}
          </ul>
          {subject && <p>Each run picks a random pin per subject. Compatible sheet models also use the pin’s image.</p>}
        </>)}
    </div>
  );
}

const types = {
  character: { label: 'Cast', icon: UserRound, color: 'bg-port-accent/15 text-port-accent-text' },
  place: { label: 'Set', icon: Mountain, color: 'bg-port-success/15 text-port-success-text' },
  object: { label: 'Object', icon: Box, color: 'bg-port-warning/15 text-port-warning-text' },
};

// The "Syncing" placeholder does not fit tiles this small, so a picture that fails shows `fallback` instead.
function CardThumb({ thumbnailKey, fallback = null, className }) {
  const [failedKey, setFailedKey] = useState(null);
  if (!thumbnailKey || failedKey === thumbnailKey) return fallback;
  return <MediaImage thumbnail alt="" loading="lazy" src={`/data/images/${encodeURIComponent(thumbnailKey)}`}
    onError={() => setFailedKey(thumbnailKey)} className={className} />;
}

function SubjectTile({ subject, card, missing, editing, onClick }) {
  const { type, source, count, sheet, sampleBoardId } = subject;
  const { icon: Icon, color } = types[type];
  const { singular, label } = libraryForType(type);
  const existing = source === 'existing';
  const title = existing ? missing ? `Missing ${singular}` : card?.name || 'Loading…' : subject.direction || `New ${singular}`;
  const status = existing ? 'Catalog' : source === 'new' ? `Save to ${label}` : 'This run only';
  return (
    <button type="button" title={title} aria-expanded={editing} onClick={onClick}
      className={`flex min-w-0 flex-[1_0_8.5rem] items-center gap-2 rounded-lg border p-1.5 text-left text-xs hover:border-port-accent/60 ${editing ? 'border-port-accent bg-port-accent/10' : 'border-port-border bg-port-bg/50'}`}>
      <CardThumb thumbnailKey={missing ? null : card?.thumbnailKey} className="size-9 shrink-0 rounded-md object-cover"
        fallback={<span className={`flex size-9 shrink-0 items-center justify-center rounded-md ${color}`}><Icon size={18} aria-hidden="true" /></span>} />
      <span className="min-w-0 flex-1">
        <span className={`line-clamp-2 wrap-anywhere font-medium ${missing ? 'text-port-warning' : 'text-port-text'}`}>
          {!existing && count > 1 && <strong>{count} × </strong>}{title}
        </span>
        <span className="flex items-center gap-1 text-port-text-muted">
          <span className="truncate">{status}</span>
          {sheet && <Images size={12} aria-label="Render sheet" className="shrink-0 text-port-accent-text" />}
          {sampleBoardId && <Palette size={12} aria-label="Board sample" className="shrink-0 text-port-accent-text" />}
        </span>
      </span>
    </button>
  );
}

function SubjectRow({ boards, index, subject, card, missing, change, remove, close }) {
  const direction = useRef(null);
  const editor = useRef(null);
  useEffect(() => {
    direction.current.focus({ preventScroll: true });
    editor.current.scrollIntoView?.({ block: 'nearest' });
  }, []);
  const { type, source, ingredientId, sheet } = subject;
  const { singular, label } = libraryForType(type);
  const title = `${singular} ${index + 1}`;
  const id = `commission-subject-${index}`;
  const existing = source === 'existing';
  return (
    <div ref={editor} className="min-w-0 scroll-mb-20 space-y-2 rounded-lg border border-port-border bg-port-bg/50 p-2">
      <div className={`grid items-center gap-2 ${existing ? 'grid-cols-[minmax(0,1fr)_auto]' : 'grid-cols-[minmax(0,1fr)_auto_3.5rem_auto]'}`}>
        {existing ? (
          missing || (card && card.type !== type)
            ? <span className="min-w-0 flex-1 text-sm text-port-warning">Missing {singular}. Remove it and choose another.</span>
            : <Link className="min-w-0 flex-1 truncate text-sm text-port-accent hover:underline" to={ingredientPath({ type, id: card?.canonicalId || ingredientId })}>
              <CardThumb thumbnailKey={card?.thumbnailKey} className="mr-2 inline-block size-10 rounded object-cover" />
              {card?.name || 'Loading…'}
            </Link>
        ) : (
          <>
            <select aria-label={`Save ${title}`} className={`${inputCls} min-w-0 flex-1`} value={source} onChange={e => change({ source: e.target.value })}>
              <option value="temporary">This run only</option>
              <option value="new">Save to {label}</option>
            </select>
            <label htmlFor={`${id}-quantity`} className="text-xs text-port-text-muted">Qty</label>
            <input id={`${id}-quantity`} type="number" min={1} max={PRODUCTION_SUBJECT_MAX} aria-label={`Number of new ${title}`} value={subject.count}
              onChange={e => change({ count: e.target.value })} className={inputCls} />
          </>
        )}
        <button type="button" aria-label={`Remove ${card?.name || title}`} onClick={remove}
          className="flex size-9 shrink-0 items-center justify-center text-port-text-muted hover:text-port-error pointer-coarse:size-11">
          <Trash2 size={16} aria-hidden="true" />
        </button>
      </div>
      <input ref={direction} id={`${id}-direction`} aria-label={`Direction for ${title}`} maxLength={PRODUCTION_DIRECTION_MAX} value={subject.direction} className={inputCls}
        placeholder={placeholders[type]} onChange={e => change({ direction: e.target.value })} />
      <div className="flex flex-wrap items-center gap-2 text-xs text-port-text-muted">
        <label htmlFor={`${id}-board`}>Sample one pin per subject</label>
        <select id={`${id}-board`} className={`${inputCls} min-w-32 flex-1`} value={subject.sampleBoardId || ''}
          onChange={e => change({ sampleBoardId: e.target.value || undefined })}>
          <option value="">No sample</option>
          {subject.sampleBoardId && !boards.some(board => board.id === subject.sampleBoardId) && <option value={subject.sampleBoardId}>Board unavailable</option>}
          {boards.map(board => <option key={board.id} value={board.id}>{board.name}</option>)}
        </select>
      </div>
      {subject.sampleBoardId && <BoardSamples key={subject.sampleBoardId} id={subject.sampleBoardId} subject sheet={sheet} />}
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="flex min-h-8 items-center gap-2 text-xs text-port-text pointer-coarse:min-h-11">
          <input id={id} type="checkbox" checked={sheet} onChange={e => change({ sheet: e.target.checked })} />
          {existing ? 'Add a new sheet to this entry' : 'Render a sheet for each'}
        </label>
        <button type="button" onClick={close} className="port-btn port-btn-secondary"><Check size={14} aria-hidden="true" />Done</button>
      </div>
    </div>
  );
}

export function useProductionCards(production) {
  const ids = production.subjects.map(s => s.ingredientId).filter(Boolean);
  return useCatalogCards(ids, { initial: ids.length ? null : EMPTY });
}

export default function ProductionSubjects({ production, selected, boards, video, universeId, patchForm }) {
  const { subjects, openingFrame } = production;
  const [picking, setPicking] = useState(null);
  const [adding, setAdding] = useState(null);
  const [editing, setEditing] = useState(null);
  const subject = subjects[editing];
  const ids = subjects.map(s => s.ingredientId).filter(Boolean);
  const { cards, missing, error, retry } = selected;
  const { total, saves, sheets } = productionCounts(production);
  const room = Math.max(0, PRODUCTION_SUBJECT_MAX - total);
  const setSubjects = next => patchForm(['production', 'subjects'], next);
  const append = entries => {
    if (!entries.length) return;
    setAdding(null);
    setEditing(subjects.length);
    setSubjects([...subjects, ...entries]);
  };
  const add = entries => append(entries.map(({ type, id }) => ({
    type, source: 'existing', ingredientId: id, direction: '', sheet: false,
  })));
  const change = (index, patch) => {
    setSubjects(subjects.map((s, i) => i === index ? { ...s, ...patch } : s));
    if (video && patch.sheet) patchForm(['production', 'openingFrame'], true);
  };

  const isMissing = s => missing.includes(s.ingredientId) || (!!cards[s.ingredientId] && cards[s.ingredientId].type !== s.type);
  const close = () => setEditing(null);
  return (
    <section className="min-w-0 space-y-2 border-t border-port-border pt-2">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-port-text">Subjects
          <span className="text-xs font-normal text-port-text-muted">{formatCount(total)}/{PRODUCTION_SUBJECT_MAX}</span>
        </h3>
        <div className="flex gap-1">
          {PRODUCTION_TYPES.map(type => (
            <button type="button" key={type} aria-label={`Add ${libraryForType(type).singular}`} title={`Add ${libraryForType(type).singular}`} aria-expanded={adding === type} disabled={!room}
              onClick={() => { close(); setAdding(adding === type ? null : type); }}
              className="inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-port-accent-text hover:bg-port-accent/10 disabled:opacity-50 aria-expanded:bg-port-accent/15 pointer-coarse:min-h-11">
              <Plus size={13} aria-hidden="true" />{types[type].label}
            </button>
          ))}
        </div>
      </div>
      {adding && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-port-bg/50 p-2">
          <button type="button" className="port-btn port-btn-secondary" aria-label={`Choose ${libraryForType(adding).singular}`}
            onClick={() => setPicking(adding)}>Choose from {libraryForType(adding).label}</button>
          <button type="button" className="port-btn port-btn-secondary" aria-label={`Invent ${libraryForType(adding).singular}`}
            onClick={() => append([{ type: adding, source: 'temporary', count: 1, direction: '', sheet: false }])}>Invent new</button>
        </div>
      )}
      {error && <ListLoadError what="the selected subjects" error={error} onRetry={retry} />}
      {subjects.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {subjects.map((entry, i) => (
            <SubjectTile key={entry.ingredientId || `${entry.type}-${i}`} subject={entry} card={cards[entry.ingredientId]} missing={isMissing(entry)}
              editing={editing === i} onClick={() => { setAdding(null); setEditing(editing === i ? null : i); }} />
          ))}
        </div>
      )}
      {subject && <SubjectRow key={editing} index={editing} subject={subject} boards={boards} card={cards[subject.ingredientId]} missing={isMissing(subject)}
        change={patch => change(editing, patch)} close={close} remove={() => { setSubjects(subjects.filter((_, i) => i !== editing)); close(); }} />}
      {total > PRODUCTION_SUBJECT_MAX && <p role="alert" className="text-xs text-port-warning">Reduce the total to {PRODUCTION_SUBJECT_MAX} subjects before saving.</p>}
      {(video || total > 0) && <div className="flex flex-wrap items-center justify-between gap-x-2 text-xs text-port-text-muted">
        {video && <label className="flex min-h-7 items-center gap-2 text-port-text pointer-coarse:min-h-11" htmlFor="commission-opening-frame">
          <input id="commission-opening-frame" aria-label="Render an opening frame" type="checkbox" checked={openingFrame} disabled={sheets > 0}
            onChange={e => patchForm(['production', 'openingFrame'], e.target.checked)} />
          Opening frame
        </label>}
        {total > 0 && <span aria-live="polite">{formatCount(saves)} {saves === 1 ? 'save' : 'saves'} · {formatCount(sheets)} {sheets === 1 ? 'sheet' : 'sheets'} per run</span>}
      </div>}
      {picking && <IngredientPicker open type={picking} multi maxSelected={room} onSelect={add} onClose={() => setPicking(null)}
        excludeIds={ids.flatMap(id => [id, cards[id]?.canonicalId].filter(Boolean))} preferUniverseId={universeId || null} />}
    </section>
  );
}
