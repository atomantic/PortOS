import { useCallback, useState } from 'react';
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
import ListLoadError from '../ui/ListLoadError.jsx';
import { Plus, X } from '../icons';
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
  const pins = subject && !sheet ? items.filter(pin => pin.words) : items;
  return (
    <div className="space-y-2 text-xs text-port-text-muted">
      <button type="button" className="text-port-accent hover:underline" aria-expanded={open} onClick={() => setOpen(!open)}>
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
                {pin.image && <img loading="lazy" src={pin.image} alt="Board pin" className="size-14 shrink-0 rounded object-cover" />}
                <span className="line-clamp-3 break-words">{pin.words || 'Image only'}</span>
              </li>
            ))}
          </ul>
          {subject && <p>Each subject gets a random pin at run time. A sheet also uses its image when the model supports it.</p>}
        </>)}
    </div>
  );
}

function SubjectRow({ boards, index, subject, card, missing, change, remove }) {
  const { type, source, ingredientId, sheet } = subject;
  const { singular, label } = libraryForType(type);
  const title = `${singular} ${index + 1}`;
  const id = `commission-subject-${index}`;
  const existing = source === 'existing';
  return (
    <div className="min-w-0 space-y-2 rounded-lg border border-port-border bg-port-bg/50 p-3">
      <div className={`grid items-center gap-2 ${existing ? 'grid-cols-[minmax(0,1fr)_auto]' : 'grid-cols-[minmax(0,1fr)_auto_3.5rem_auto]'}`}>
        {existing ? (
          missing || (card && card.type !== type)
            ? <span className="min-w-0 flex-1 text-sm text-port-warning">Missing {singular}. Remove it and choose another.</span>
            : <Link className="min-w-0 flex-1 truncate text-sm text-port-accent hover:underline" to={ingredientPath({ type, id: card?.canonicalId || ingredientId })}>
              {card?.thumbnailKey && <img alt="" loading="lazy" src={`/data/images/${encodeURIComponent(card.thumbnailKey)}`} className="mr-2 inline-block size-10 rounded object-cover" />}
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
          className="flex size-9 shrink-0 items-center justify-center text-port-text-muted hover:text-port-text pointer-coarse:size-11">
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <input id={`${id}-direction`} aria-label={`Direction for ${title}`} maxLength={PRODUCTION_DIRECTION_MAX} value={subject.direction} className={inputCls}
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
      <label htmlFor={id} className="flex items-center gap-2 text-xs text-port-text">
        <input id={id} type="checkbox" checked={sheet} onChange={e => change({ sheet: e.target.checked })} />
        {existing ? 'Add a new sheet to this entry' : 'Render a sheet for each'}
      </label>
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
  const ids = subjects.map(s => s.ingredientId).filter(Boolean);
  const { cards, missing, error, retry } = selected;
  const { total, saves, sheets } = productionCounts(production);
  const room = Math.max(0, PRODUCTION_SUBJECT_MAX - total);
  const setSubjects = next => patchForm(['production', 'subjects'], next);
  const add = entries => setSubjects([...subjects, ...entries.map(({ type, id }) => ({
    type, source: 'existing', ingredientId: id, direction: '', sheet: false,
  }))]);
  const change = (index, patch) => {
    setSubjects(subjects.map((s, i) => i === index ? { ...s, ...patch } : s));
    if (video && patch.sheet) patchForm(['production', 'openingFrame'], true);
  };

  return (
    <section className="min-w-0 space-y-3 border-t border-port-border pt-4">
      <h3 className="text-sm font-semibold text-port-text">Cast, environments &amp; objects</h3>
      <p className="text-xs text-port-text-muted">Mix catalog picks with new designs. Saved designs create fresh catalog entries on every run.</p>
      {error && <ListLoadError what="the selected subjects" error={error} onRetry={retry} />}
      {PRODUCTION_TYPES.map(type => {
        const { label, singular } = libraryForType(type);
        return (
          <div className="space-y-2" key={type}>
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="mr-auto text-sm font-medium text-port-text">{label}</h4>
              <button type="button" id={type === 'character' ? 'commission-add-subject' : undefined} className="port-btn port-btn-secondary" disabled={!room} aria-label={`Choose ${singular}`} onClick={() => setPicking(type)}>Choose</button>
              <button type="button" className="port-btn port-btn-secondary" disabled={!room} aria-label={`Invent ${singular}`}
                onClick={() => setSubjects([...subjects, { type, source: 'temporary', count: 1, direction: '', sheet: false }])}>
                <Plus size={14} aria-hidden="true" /> Invent
              </button>
            </div>
            {subjects.map((subject, index) => subject.type === type && (
              <SubjectRow boards={boards} key={subject.ingredientId || `${type}-${index}`} index={index} subject={subject}
                card={cards[subject.ingredientId]} missing={missing.includes(subject.ingredientId)}
                change={patch => change(index, patch)} remove={() => setSubjects(subjects.filter((_, i) => i !== index))} />
            ))}
          </div>
        );
      })}
      {total > PRODUCTION_SUBJECT_MAX && <p role="alert" className="text-xs text-port-warning">Reduce the total to {PRODUCTION_SUBJECT_MAX} subjects before saving.</p>}
      {video && <label className="flex items-start gap-2 text-sm text-port-text" htmlFor="commission-opening-frame">
        <input id="commission-opening-frame" type="checkbox" className="mt-1" checked={openingFrame} disabled={sheets > 0}
          onChange={e => patchForm(['production', 'openingFrame'], e.target.checked)} />
        Render an opening frame and use it to start the video
      </label>}
      {(total > 0 || (video && openingFrame)) && (
        <div aria-live="polite" className="space-y-1 rounded-lg bg-port-card p-3 text-xs text-port-text">
          <p>{formatCount(total)} of {PRODUCTION_SUBJECT_MAX} subjects · {formatCount(saves)} new catalog {saves === 1 ? 'entry' : 'entries'} · {formatCount(sheets)} {sheets === 1 ? 'sheet' : 'sheets'}{video && openingFrame ? ' · 1 opening frame' : ''} per run</p>
          <p className="text-port-text-muted">Reference images guide the scene up to the image model’s input limit. The prompt describes every subject.</p>
        </div>
      )}
      {picking && <IngredientPicker open type={picking} multi maxSelected={room} onSelect={add} onClose={() => setPicking(null)}
        excludeIds={ids.flatMap(id => [id, cards[id]?.canonicalId].filter(Boolean))} preferUniverseId={universeId || null} />}
    </section>
  );
}
