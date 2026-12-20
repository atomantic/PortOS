import { useId, useMemo } from 'react';
import { ArrowLeft, ArrowRight, Film, Image as ImageIcon, Sparkles, X } from '../../icons';
import { formatCount } from '../../../lib/formatters.js';
import MediaImage from '../../MediaImage';
import { itemMediaThumb } from '../makingOfMedia.js';
import {
  MAKING_OF_ITEM_ROLE_LABELS,
  MAKING_OF_X_MAX_MEDIA_PER_POST,
  autoDistributeMakingOfPartItems,
} from '../../../../../server/lib/musicVideo/musicVideoMakingOfStoryShared.js';

function buildPartItemIds(parts, partIndex, updater) {
  const next = parts.map((part) => part.items.map((item) => item.id));
  while (next.length <= partIndex) next.push([]);
  next[partIndex] = updater([...next[partIndex]]);
  return next;
}

export default function MakingOfThreadParts({
  post, items, busy, stagedMediaItems, otherMediaItems,
  resolvedParts, closingVideoLinkText, updatePost, onOpenPreview,
}) {
  const prefix = useId();
  const idFor = (name) => `${prefix}-${name}`;
  const { totalPartMedia, hasExplicitPartMedia, partChoices } = useMemo(() => ({
    totalPartMedia: resolvedParts.reduce((sum, part) => sum + part.items.length, 0),
    hasExplicitPartMedia: (post.partItemIds || []).some((bucket) => Array.isArray(bucket) && bucket.length > 0),
    partChoices: resolvedParts.map((part) => {
      const partIds = new Set(part.items.map((entry) => entry.id));
      return {
        stagedChoices: stagedMediaItems.filter((entry) => !partIds.has(entry.id)),
        bankChoices: otherMediaItems.filter((entry) => !partIds.has(entry.id)),
      };
    }),
  }), [resolvedParts, post.partItemIds, stagedMediaItems, otherMediaItems]);

  const addItemToPart = (partIndex, itemId) => {
    if (!itemId) return;
    const nextPartItemIds = buildPartItemIds(resolvedParts, partIndex, (bucket) => {
      if (bucket.includes(itemId) || bucket.length >= MAKING_OF_X_MAX_MEDIA_PER_POST) return bucket;
      return [...bucket, itemId];
    });
    const nextItemIds = (post.itemIds || []).includes(itemId)
      ? post.itemIds
      : [...(post.itemIds || []), itemId];
    updatePost({ itemIds: nextItemIds, partItemIds: nextPartItemIds });
  };

  const removeItemFromPart = (partIndex, itemId) => {
    const nextPartItemIds = buildPartItemIds(resolvedParts, partIndex, (bucket) => bucket.filter((id) => id !== itemId));
    updatePost({ partItemIds: nextPartItemIds });
  };

  const moveItemInPart = (partIndex, mediaIndex, delta) => {
    const nextPartItemIds = buildPartItemIds(resolvedParts, partIndex, (bucket) => {
      const target = mediaIndex + delta;
      if (target < 0 || target >= bucket.length) return bucket;
      [bucket[mediaIndex], bucket[target]] = [bucket[target], bucket[mediaIndex]];
      return bucket;
    });
    updatePost({ partItemIds: nextPartItemIds });
  };

  const handleAutoAssignMedia = () => {
    const distributed = autoDistributeMakingOfPartItems(post, items);
    updatePost({ partItemIds: distributed });
  };

  if (resolvedParts.length === 0) return null;
  return (
    <div className="space-y-2">
      {resolvedParts.length > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-port-text-muted">
          <span>
            {formatCount(resolvedParts.length)} thread parts · {formatCount(totalPartMedia, { fallback: '0' })} attached across parts (up to {MAKING_OF_X_MAX_MEDIA_PER_POST} images/videos per post)
          </span>
          {!hasExplicitPartMedia && stagedMediaItems.length > 0 && (
            <button type="button" disabled={busy} onClick={handleAutoAssignMedia}
              className="inline-flex min-h-[44px] items-center gap-1 rounded border border-port-border px-2 py-0.5 text-[11px] text-port-text hover:bg-port-bg disabled:opacity-50 pointer-fine:sm:min-h-[26px]">
              <Sparkles size={11} aria-hidden="true" /> Auto-assign staged media
            </button>
          )}
        </div>
      )}

      {resolvedParts.map((part, index) => {
        const { stagedChoices, bankChoices } = partChoices[index];
        const canAddMore = part.items.length < MAKING_OF_X_MAX_MEDIA_PER_POST && (stagedChoices.length > 0 || bankChoices.length > 0);
        return (
          <div key={`${post.id}-part-${part.index}`} className="rounded border border-port-border bg-port-bg p-2.5 text-xs space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-medium text-port-text-muted">
              <span>
                {resolvedParts.length > 1 ? `Part ${part.index + 1} of ${resolvedParts.length}` : 'Post body'}
              </span>
              <span>
                {formatCount(part.text.length, { fallback: '0' })} chars · {formatCount(part.items.length, { fallback: '0' })}/{MAKING_OF_X_MAX_MEDIA_PER_POST} media
              </span>
            </div>
            <p className="text-port-text whitespace-pre-wrap break-words">{part.text}</p>

            {/* Per-part media attachments */}
            <div className="space-y-1.5 border-t border-port-border/60 pt-2">
              {part.items.length > 0 && (
                <ul className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {part.items.map((item, mediaIdx) => {
                    const thumb = itemMediaThumb(item);
                    const previewKey = item.assetId ? `${item.kind === 'video' ? 'video' : 'image'}:${item.assetId}` : null;
                    return (
                      <li key={item.id} className="flex items-center gap-2 rounded border border-port-border bg-port-card p-1.5 min-w-0">
                        {thumb ? (
                          <button type="button" onClick={() => previewKey && onOpenPreview?.(previewKey)}
                            aria-label={`Preview ${item.label || item.assetId}`}
                            className="relative h-11 w-16 shrink-0 overflow-hidden rounded border border-port-border bg-black">
                            <MediaImage thumbnail src={thumb} alt="" loading="lazy" className="h-full w-full object-cover" />
                            {item.kind === 'video' && (
                              <span className="port-media-overlay-strong absolute top-0.5 right-0.5 rounded p-0.5" aria-hidden="true">
                                <Film size={9} />
                              </span>
                            )}
                          </button>
                        ) : (
                          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded border border-port-border bg-port-bg text-port-text-muted">
                            <ImageIcon size={14} aria-hidden="true" />
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[11px] font-medium text-port-text">{item.label || item.assetId}</p>
                          <p className="text-[10px] text-port-text-muted">
                            {item.kind === 'video' ? 'Video' : 'Image'} · {MAKING_OF_ITEM_ROLE_LABELS[item.role] || item.role}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <button type="button" disabled={busy || mediaIdx === 0}
                            onClick={() => moveItemInPart(part.index, mediaIdx, -1)}
                            aria-label={`Move ${item.label || 'media'} earlier in part ${part.index + 1}`}
                            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-port-border disabled:opacity-40 pointer-fine:sm:min-h-[24px] pointer-fine:sm:min-w-[24px]">
                            <ArrowLeft size={10} aria-hidden="true" />
                          </button>
                          <button type="button" disabled={busy || mediaIdx === part.items.length - 1}
                            onClick={() => moveItemInPart(part.index, mediaIdx, 1)}
                            aria-label={`Move ${item.label || 'media'} later in part ${part.index + 1}`}
                            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-port-border disabled:opacity-40 pointer-fine:sm:min-h-[24px] pointer-fine:sm:min-w-[24px]">
                            <ArrowRight size={10} aria-hidden="true" />
                          </button>
                          <button type="button" disabled={busy}
                            onClick={() => removeItemFromPart(part.index, item.id)}
                            aria-label={`Remove ${item.label || 'media'} from part ${part.index + 1}`}
                            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-port-border text-port-text-muted hover:text-port-error pointer-fine:sm:min-h-[24px] pointer-fine:sm:min-w-[24px]">
                            <X size={10} aria-hidden="true" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
              {canAddMore && (
                <div className="flex items-center gap-1.5 min-w-0">
                  <label htmlFor={idFor(`part-media-${part.index}`)} className="sr-only">
                    Add image or video to part {part.index + 1} of {post.title}
                  </label>
                  <select id={idFor(`part-media-${part.index}`)} value="" disabled={busy}
                    onChange={(e) => addItemToPart(part.index, e.target.value)}
                    className="max-w-full rounded border border-port-border bg-port-card px-2 py-1 text-[11px] min-h-[44px] pointer-fine:sm:min-h-[26px]">
                    <option value="">+ Add image/video to Part {part.index + 1} ({part.items.length}/{MAKING_OF_X_MAX_MEDIA_PER_POST})…</option>
                    {stagedChoices.length > 0 && (
                      <optgroup label="Staged for this post">
                        {stagedChoices.map((entry) => (
                          <option key={entry.id} value={entry.id}>
                            [{entry.kind === 'video' ? 'Video' : 'Image'}] {entry.label || entry.assetId}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {bankChoices.length > 0 && (
                      <optgroup label="Making-Of bank">
                        {bankChoices.map((entry) => (
                          <option key={entry.id} value={entry.id}>
                            [{entry.kind === 'video' ? 'Video' : 'Image'}] {entry.label || entry.assetId}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>
              )}
            </div>
          </div>
        );
      })}

      {closingVideoLinkText && (
        <div className="rounded border border-dashed border-port-accent/40 bg-port-bg/60 p-2.5 text-xs space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-medium text-port-accent">
            <span>Part {resolvedParts.length + 1} · Auto-appended on Fill X draft</span>
            <span>{formatCount(closingVideoLinkText.length, { fallback: '0' })} chars</span>
          </div>
          <p className="text-port-text whitespace-pre-wrap break-words">{closingVideoLinkText}</p>
        </div>
      )}
    </div>
  );
}
