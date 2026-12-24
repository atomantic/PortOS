/**
 * CatalogCard — a single Creative Ingredient card.
 *
 * Extracted from Catalog.jsx (#1762) so the flat grid AND the albums grouped
 * view render identical cards. The card is one big <Link> (clicking anywhere
 * opens the editor); the selection check and the armed two-click delete
 * control are absolute-positioned siblings of the Link so their clicks never
 * bubble to the anchor.
 *
 * A record with a picture, or one that is a picture subject (character, place,
 * object), is a 3:4 picture card. Text records with no picture (ideas, scenes)
 * keep a two-column-wide row in the same grid.
 *
 * The card is the only container: selection is a round check on its top-left
 * corner and delete is a bare icon, so no boxed control sits inside the card.
 * On fine pointers both appear on hover or focus; the check stays visible
 * while anything is selected and on touch, where there is no hover.
 */

import { Link, useLocation } from '../../lib/router/index.js';
import { Check, Sparkles, Trash2 } from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import CatalogImageAction from './CatalogImageAction';
import CardCover, { useCardCover } from './CardCover';
import OwnershipNote from './OwnershipNote';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { payloadSnippet } from '../../lib/catalogTypes';
import { ingredientPath, libraryForType, usageSummary } from '../../lib/creativeLibraries';

function TypeBadge({ type, getType }) {
  const meta = getType(type);
  if (!meta) return null;
  return (
    <span className={`inline-block text-[10px] uppercase tracking-wider px-2 py-0.5 rounded border ${meta.badgeColor}`}>
      {meta.label}
    </span>
  );
}

export default function CatalogCard({
  ingredient: it,
  getType,
  selected,
  selectionActive = false,
  onToggleSelect,
  armed,
  onArm,
  onCancelArm,
  onConfirmDelete,
}) {
  const name = it.name || '(untitled)';
  const deleteRef = useSwapFocus(armed);
  // Back on the record returns to this card in its filtered list, also from a record that opens in Casting.
  const { pathname, search } = useLocation();
  const list = new URLSearchParams(search);
  list.set('at', it.id);
  const to = `${ingredientPath(it)}?${new URLSearchParams({ returnTo: `${pathname}?${list}` })}`;
  const [cover, onCover] = useCardCover(it);
  const isPicture = !!cover || !!libraryForType(it.type);
  const role = typeof it.payload?.role === 'string' ? it.payload.role : '';
  const snippet = payloadSnippet(it.payload, it.type, 120, getType);
  const usage = usageSummary(it.usage);
  const tags = (it.tags || []).slice(0, 4);
  const showCheck = selected || selectionActive;
  return (
    <li
      data-ingredient-id={it.id}
      className={`group relative min-w-0 bg-port-card border rounded-lg overflow-hidden transition-colors ${
        isPicture ? 'flex flex-col' : 'col-span-2 self-start'
      } ${
        selected
          ? 'border-port-accent ring-1 ring-port-accent'
          : 'border-port-border hover:border-port-accent/60'
      }`}
    >
      {/* 44px hit area whose round check sits on the card's top-left
          corner. Hidden while the delete band is armed, which it would cover. */}
      {!armed && <label
        className={`absolute top-1 left-1 z-10 flex h-11 w-11 cursor-pointer items-center justify-center transition-opacity ${
          showCheck ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100'
        }`}
        title={`Select ${name}`}
      >
        <input
          type="checkbox"
          checked={selected}
          onChange={() => onToggleSelect(it)}
          aria-label={`Select ${name}`}
          className="peer sr-only"
        />
        <span
          aria-hidden="true"
          className={`flex h-5 w-5 items-center justify-center rounded-full border-2 shadow transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-port-accent ${
            selected ? 'border-port-accent bg-port-accent text-port-on-accent' : 'port-media-overlay border-port-border'
          }`}
        >
          {selected && <Check size={12} strokeWidth={3} />}
        </span>
      </label>}
      {/* Armed delete: a full-width band above the card body (the house
          inline-confirm pattern) rather than a corner overlay, so the name of
          the thing being deleted stays readable. */}
      {armed && (
        <InlineConfirmRow
          variant="separator"
          stacked={isPicture}
          question={`Delete "${name}"?`}
          confirmText="Delete"
          cancelText="Cancel"
          onConfirm={() => onConfirmDelete(it)}
          onCancel={onCancelArm}
        />
      )}
      {isPicture ? <>
        <Link to={to} className="block flex-1 min-w-0">
          <CardCover src={cover} alt={name} />
          <span className="flex flex-col gap-0.5 px-2.5 py-2 min-w-0">
            <span className="text-sm text-port-text font-medium truncate">{name}</span>
            {role ? <span className="text-xs text-port-accent truncate">{role}</span>
              : <span><TypeBadge type={it.type} getType={getType} /></span>}
            <OwnershipNote ingredient={it} className="text-[11px] truncate" />
            {snippet && snippet !== role && <span className="text-xs text-port-text-muted truncate">{snippet}</span>}
          </span>
        </Link>
        {!cover && <div className="border-t border-port-border p-2">
          <CatalogImageAction ingredient={it} getType={getType} onCover={onCover} />
        </div>}
      </> : <>
        <Link to={to} className="flex gap-3 p-3 pb-1 pr-10">
          <span className="w-[72px] h-[72px] shrink-0 rounded-md bg-port-bg flex items-center justify-center">
            <Sparkles size={18} className="text-port-text-muted" aria-hidden="true" />
          </span>
          <span className="flex flex-col gap-1 min-w-0 flex-1">
            <span className="block text-port-text font-medium truncate">{name}</span>
            <OwnershipNote ingredient={it} className="text-xs truncate" />
            {usage && <span className="text-xs text-port-text-muted truncate">{usage}</span>}
            <span className="flex items-center gap-x-2 gap-y-1 flex-wrap text-[11px] text-port-text-muted">
              <TypeBadge type={it.type} getType={getType} />
              {tags.map((tag) => <span key={tag}>#{tag}</span>)}
            </span>
            {snippet ? <span className="text-xs text-port-text-muted line-clamp-2">{snippet}</span> : null}
          </span>
        </Link>
        {/* Aligned with the text column: 12px padding + 72px thumb + 12px gap. */}
        <div className="px-3 pb-2 pl-24">
          <CatalogImageAction ingredient={it} getType={getType} onCover={onCover} />
        </div>
      </>}
      {/* The arm button is a sibling of the <Link>, not a descendant, so its
          click never traverses the anchor. It gives way to the confirm band
          above once armed, so the card never shows two delete affordances. */}
      {!armed && (
        <button
          ref={deleteRef}
          type="button"
          onClick={() => onArm(it.id)}
          className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 absolute top-1.5 right-1.5 flex items-center justify-center p-2 rounded hover:text-port-error opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 transition-opacity ${
            isPicture ? 'port-media-overlay' : 'text-port-text-muted'
          }`}
          aria-label={`Delete ${name}`}
          title="Delete ingredient"
        >
          <Trash2 size={16} />
        </button>
      )}
    </li>
  );
}
