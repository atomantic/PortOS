/**
 * CatalogCard — a single Creative Ingredient card.
 *
 * Extracted from Catalog.jsx (#1762) so the flat grid AND the albums grouped
 * view render identical cards. The card is one big <Link> (clicking anywhere
 * opens the editor); the selection check and the armed two-click delete
 * control are absolute-positioned siblings of the Link so their clicks never
 * bubble to the anchor.
 *
 * The card is the only container: selection is a round check on the
 * thumbnail's corner and delete is a bare icon, so no boxed control sits
 * inside the card. On fine pointers both appear on hover or focus; the check
 * stays visible while anything is selected and on touch, where there is no
 * hover.
 */

import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Check, Sparkles, Trash2 } from '../icons';
import MediaImage from '../MediaImage';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import CatalogImageAction from './CatalogImageAction';
import { payloadSnippet } from '../../lib/catalogTypes';
import { ingredientPath, ingredientCoverUrl, usageSummary } from '../../lib/creativeLibraries';

function TypeBadge({ type, getType }) {
  const meta = getType(type);
  if (!meta) return null;
  return (
    <span className={`inline-block text-[10px] uppercase tracking-wider px-2 py-0.5 rounded border ${meta.badgeColor}`}>
      {meta.label}
    </span>
  );
}

// Card thumbnail: the ingredient's portrait (or most recent reference image)
// from the media library, else its universe canon image (ingredientCoverUrl). With no image we show a
// dimmed Sparkles placeholder; with one we render through <MediaImage>, which
// tolerates a not-yet-arrived peer asset (shows "Syncing" and auto-swaps to the
// live image on the asset-arrived event) instead of permanently breaking on a
// transient 404. Either way the slot keeps a fixed footprint so the grid aligns.
function CardThumb({ src, alt }) {
  return (
    <div className="w-[72px] h-[72px] shrink-0 rounded-md overflow-hidden bg-port-bg flex items-center justify-center">
      {src ? (
        <MediaImage
          thumbnail
          src={src}
          alt={alt}
          className="w-full h-full object-cover"
          loading="lazy"
        />
      ) : (
        <Sparkles size={18} className="text-gray-600" aria-hidden="true" />
      )}
    </div>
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
  const [generatedCover, setGeneratedCover] = useState(null);
  const snippet = payloadSnippet(it.payload, it.type, 120, getType);
  const usage = usageSummary(it.usage);
  const tags = (it.tags || []).slice(0, 4);
  const showCheck = selected || selectionActive;
  return (
    <li
      className={`group relative bg-port-card border rounded-lg overflow-hidden transition-colors ${
        selected
          ? 'border-port-accent ring-1 ring-port-accent'
          : 'border-port-border hover:border-port-accent/60'
      }`}
    >
      {/* 44px hit area whose round check sits on the thumbnail's top-left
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
            selected ? 'border-port-accent bg-port-accent text-port-on-accent' : 'port-media-overlay border-gray-400'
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
          question={`Delete "${name}"?`}
          confirmText="Delete"
          cancelText="Cancel"
          onConfirm={() => onConfirmDelete(it)}
          onCancel={onCancelArm}
        />
      )}
      <Link
        to={ingredientPath(it)}
        className="flex gap-3 p-3 pb-1 pr-10"
      >
        <CardThumb src={ingredientCoverUrl(it) || generatedCover} alt={name} />
        <span className="flex flex-col gap-1 min-w-0 flex-1">
          <span className="block text-white font-medium truncate">{name}</span>
          <span className="text-xs text-gray-400 truncate">
            {it.owningUniverse
              ? it.owningUniverse.name
              : <span className="text-port-warning">Ownership needs review</span>}
            {usage && <span className="text-gray-500"> · {usage}</span>}
          </span>
          <span className="flex items-center gap-x-2 gap-y-1 flex-wrap text-[11px] text-gray-500">
            <TypeBadge type={it.type} getType={getType} />
            {tags.map((tag) => <span key={tag}>#{tag}</span>)}
          </span>
          {snippet ? (
            <span className="text-xs text-gray-400 line-clamp-2">{snippet}</span>
          ) : null}
        </span>
      </Link>
      {/* Aligned with the text column: 12px padding + 72px thumb + 12px gap. */}
      <div className="px-3 pb-2 pl-24">
        <CatalogImageAction ingredient={it} getType={getType} onCover={setGeneratedCover} />
      </div>
      {/* The arm button is a sibling of the <Link>, not a descendant, so its
          click never traverses the anchor. It gives way to the confirm band
          above once armed, so the card never shows two delete affordances. */}
      {!armed && (
        <button
          type="button"
          onClick={() => onArm(it.id)}
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 absolute top-1.5 right-1.5 p-2 rounded text-gray-500 hover:text-port-error opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 transition-opacity"
          aria-label={`Delete ${name}`}
          title="Delete ingredient"
        >
          <Trash2 size={16} />
        </button>
      )}
    </li>
  );
}
