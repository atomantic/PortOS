import { memo, useId } from 'react';
import { Film, Image as ImageIcon, Star } from '../icons';
import MediaImage from '../MediaImage';
import MediaPendingDeleteNotice from './MediaPendingDeleteNotice';
import HiddenMark from './HiddenMark';
import { tileAriaLabel } from './tileAriaLabel';
import { mediaDisplayText } from './normalize';
import { formatDateTime } from '../../lib/formatters';

/**
 * Pure full-bleed media tile for gallery grids — hides all card metadata and
 * action rows so the entire viewport is dedicated to images and video
 * thumbnails. Clicking opens the preview lightbox where full metadata lives.
 */
function MediaGalleryTile({
  item,
  onPreview,
  onClick,
  selected = false,
  selectionLabel = null,
  disabled = false,
  starred = false,
  onToggleStar,
  // A delete queued on the owning peer stays visible here, with its cancel
  // control, because the tile hides the card row that normally carries it.
  onCancelPendingDelete,
  pendingPeerName = null,
  marksHidden = false,
  aspectClass = 'aspect-square',
}) {
  const { kind, previewUrl, thumbnailUrl, downloadUrl } = item;
  const label = mediaDisplayText(item);
  const isVideo = kind === 'video';
  const videoPreviewUrl = isVideo && item.filename ? downloadUrl : undefined;
  const handleTileClick = onClick || (() => onPreview?.(item));

  const selectionOrderId = useId();

  return (
    <div
      className={`group relative min-w-0 ${aspectClass} rounded-lg overflow-hidden bg-port-bg border transition-colors [&_button:focus-visible]:-outline-offset-2! ${
        selected ? 'border-port-accent ring-2 ring-port-accent/60' : 'border-port-border/60 hover:border-port-accent/70'
      }`}
    >
      <button
        type="button"
        // Shift extends a selection; without this the browser also marks the text in between.
        onMouseDown={(event) => { if (onClick && event.shiftKey) event.preventDefault(); }}
        onClick={(event) => handleTileClick(item, event)}
        aria-label={tileAriaLabel(onClick ? 'Select' : 'Preview', isVideo ? 'video' : 'image', label)}
        aria-pressed={onClick ? Boolean(selected) : undefined}
        aria-describedby={onClick && selected && selectionLabel != null ? selectionOrderId : undefined}
        title={[label, formatDateTime(item.createdAt, null)].filter(Boolean).join('\n') || undefined}
        disabled={disabled}
        className="block w-full h-full disabled:cursor-not-allowed disabled:opacity-40"
      >
        {previewUrl || videoPreviewUrl ? (
          <MediaImage
            src={thumbnailUrl || previewUrl}
            fallbackSrc={kind === 'image' ? previewUrl : undefined}
            fallbackVideoSrc={videoPreviewUrl}
            assetSrc={isVideo ? videoPreviewUrl : previewUrl}
            alt={label || (isVideo ? 'Generated video thumbnail' : 'Generated image')}
            className={`w-full h-full object-cover transition-transform duration-200 group-hover:scale-[1.02] ${item.pendingDelete ? 'opacity-50' : ''}`}
            loading="lazy"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-port-text-subtle">
            {isVideo ? <Film className="w-8 h-8" /> : <ImageIcon className="w-8 h-8" />}
          </div>
        )}
      </button>

      {item.pendingDelete && (
        // Centered, so it clears the corner controls (selection, star, cover, video badge);
        // the opaque backing keeps the warning tint legible over photography.
        <div className="absolute inset-x-1 top-1/2 -translate-y-1/2 rounded port-media-overlay-strong">
          <MediaPendingDeleteNotice item={item} peerName={pendingPeerName} onCancel={onCancelPendingDelete} />
        </div>
      )}

      {selectionLabel != null && (
        <div id={selectionOrderId} aria-hidden="true" className="absolute top-1.5 left-1.5 w-5 h-5 rounded-full bg-port-accent text-port-on-accent text-[10px] font-bold flex items-center justify-center pointer-events-none">
          <span className="sr-only">Selection order </span>
          {selectionLabel}
        </div>
      )}

      <div className="absolute bottom-1.5 right-1.5 flex items-center gap-1 pointer-events-none">
        {marksHidden && item.hidden && <HiddenMark />}
        {isVideo && (
          <span
            className="px-1.5 py-0.5 rounded port-media-overlay port-media-overlay-item text-[10px] font-medium inline-flex items-center gap-1"
            aria-hidden="true"
          >
            <Film className="w-3 h-3" />
          </span>
        )}
      </div>

      {onToggleStar && (
        <div
          className={`absolute bottom-0.5 left-0.5 pointer-events-none transition-opacity ${
            starred ? 'opacity-100' : 'opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:group-focus-within:opacity-100'
          }`}
        >
          <button
            type="button"
            onClick={() => onToggleStar(item)}
            className="pointer-events-auto min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-port-accent"
            title={starred ? 'Unfavorite' : 'Favorite'}
            aria-label={starred ? 'Unfavorite' : 'Favorite'}
            aria-pressed={starred}
          >
            <span className={`w-7 h-7 rounded-full flex items-center justify-center port-media-overlay-item ${starred ? 'bg-port-warning/90 text-port-on-warning' : 'port-media-overlay-strong text-port-text-muted'}`}>
              <Star className={`w-3.5 h-3.5 ${starred ? 'fill-current' : ''}`} />
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

export default memo(MediaGalleryTile);
