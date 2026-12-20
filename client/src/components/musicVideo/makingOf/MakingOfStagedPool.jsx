import { useId } from 'react';
import { ArrowLeft, ArrowRight, Download, Film, Image as ImageIcon, Pencil, X } from '../../icons';
import { formatCount } from '../../../lib/formatters.js';
import MediaImage from '../../MediaImage';
import { itemMediaHref, itemMediaThumb } from '../makingOfMedia.js';
import { MAKING_OF_ITEM_ROLE_LABELS } from '../../../../../server/lib/musicVideo/musicVideoMakingOfStoryShared.js';

export default function MakingOfStagedPool({
  post, busy, attachedItems, availableItems, partBadgesByItemId, updatePost, onOpenPreview, onEditItem,
}) {
  const prefix = useId();
  const idFor = (name) => `${prefix}-${name}`;
  const attachItem = (itemId) => {
    if (!itemId) return;
    const next = [...(post.itemIds || []), itemId];
    updatePost({ itemIds: next });
  };

  const detachItem = (itemId) => {
    const nextItemIds = (post.itemIds || []).filter((id) => id !== itemId);
    const nextPartItemIds = (post.partItemIds || []).map((bucket) => bucket.filter((id) => id !== itemId));
    updatePost({ itemIds: nextItemIds, partItemIds: nextPartItemIds });
  };

  const moveItem = (index, delta) => {
    const target = index + delta;
    const current = [...(post.itemIds || [])];
    if (target < 0 || target >= current.length) return;
    [current[index], current[target]] = [current[target], current[index]];
    updatePost({ itemIds: current });
  };

  return (
    <div className="space-y-2 border-t border-port-border pt-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-port-text-muted">
          Staged media pool ({formatCount(attachedItems.length, { fallback: '0' })})
        </span>
        {availableItems.length > 0 && (
          <div className="flex items-center gap-1.5 min-w-0">
            <label htmlFor={idFor('attach')} className="sr-only">Attach captured item to {post.title}</label>
            <select id={idFor('attach')} value="" disabled={busy}
              onChange={(e) => { attachItem(e.target.value); }}
              className="max-w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-[28px]">
              <option value="">+ Attach from bank…</option>
              {availableItems.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  [{MAKING_OF_ITEM_ROLE_LABELS[entry.role] || entry.role}] {entry.label || entry.assetId || 'Note'}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {attachedItems.length > 0 ? (
        <ol className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {attachedItems.map((item, idx) => {
            const thumb = itemMediaThumb(item);
            const href = itemMediaHref(item);
            const previewKey = item.assetId ? `${item.kind === 'video' ? 'video' : 'image'}:${item.assetId}` : null;
            const partNums = partBadgesByItemId.get(item.id) || [];
            return (
              <li key={item.id} className="min-w-0 rounded border border-port-border bg-port-bg p-2 space-y-1.5">
                <div className="flex items-start gap-2 min-w-0">
                  {thumb ? (
                    <button type="button" onClick={() => previewKey && onOpenPreview?.(previewKey)}
                      aria-label={`Preview ${item.label || item.assetId}`}
                      className="relative h-14 w-24 shrink-0 overflow-hidden rounded border border-port-border bg-black">
                      <MediaImage thumbnail src={thumb} alt="" loading="lazy" className="h-full w-full object-cover" />
                      <span className="port-media-overlay-strong absolute bottom-0.5 left-0.5 rounded px-1 text-[10px]">
                        {idx + 1}
                      </span>
                      {item.kind === 'video' && (
                        <span className="port-media-overlay-strong absolute top-0.5 right-0.5 rounded p-0.5" aria-hidden="true">
                          <Film size={10} />
                        </span>
                      )}
                    </button>
                  ) : (
                    <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded border border-port-border bg-port-card text-port-text-muted">
                      <ImageIcon size={16} aria-hidden="true" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="text-xs font-medium break-words">{item.label || item.assetId || 'Note'}</p>
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-[11px] text-port-text-muted">
                        {MAKING_OF_ITEM_ROLE_LABELS[item.role] || item.role}
                      </span>
                      {partNums.map((num) => (
                        <span key={num} className="rounded bg-port-accent/15 px-1 text-[10px] font-medium text-port-accent">
                          Part {num}
                        </span>
                      ))}
                    </div>
                    {item.note && <p className="line-clamp-2 text-[11px] text-port-text-muted break-words">{item.note}</p>}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <button type="button" disabled={busy || idx === 0} onClick={() => moveItem(idx, -1)}
                    aria-label={`Move ${item.label || 'item'} earlier`}
                    className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-port-border text-xs disabled:opacity-40 pointer-fine:sm:min-h-[24px] pointer-fine:sm:min-w-[24px]">
                    <ArrowLeft size={11} aria-hidden="true" />
                  </button>
                  <button type="button" disabled={busy || idx === attachedItems.length - 1} onClick={() => moveItem(idx, 1)}
                    aria-label={`Move ${item.label || 'item'} later`}
                    className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-port-border text-xs disabled:opacity-40 pointer-fine:sm:min-h-[24px] pointer-fine:sm:min-w-[24px]">
                    <ArrowRight size={11} aria-hidden="true" />
                  </button>
                  {href && (
                    <a href={href} download={item.assetId || undefined}
                      aria-label={`Download ${item.label || item.assetId}`}
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-port-border text-port-text-muted hover:text-port-text pointer-fine:sm:min-h-[24px] pointer-fine:sm:min-w-[24px]">
                      <Download size={11} aria-hidden="true" />
                    </a>
                  )}
                  <button type="button" onClick={() => onEditItem?.(item)}
                    className="inline-flex min-h-[44px] items-center gap-1 rounded border border-port-border px-1.5 text-[11px] text-port-text-muted hover:text-port-text pointer-fine:sm:min-h-[24px]">
                    <Pencil size={11} aria-hidden="true" /> Edit
                  </button>
                  <button type="button" disabled={busy} onClick={() => detachItem(item.id)}
                    aria-label={`Detach ${item.label || 'item'} from post`}
                    className="ml-auto inline-flex min-h-[44px] items-center gap-0.5 rounded border border-port-border px-1.5 text-[11px] text-port-text-muted hover:text-port-error pointer-fine:sm:min-h-[24px]">
                    <X size={11} aria-hidden="true" /> Detach
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="text-xs text-port-text-muted">No media attached yet. Attach stills, clips, or references from your bank below.</p>
      )}
    </div>
  );
}
