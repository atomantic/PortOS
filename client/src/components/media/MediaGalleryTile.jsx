import { memo } from 'react';
import { Film, Image as ImageIcon, Star } from '../icons';
import MediaImage from '../MediaImage';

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
  aspectClass = 'aspect-square',
}) {
  const { kind, prompt, previewUrl, thumbnailUrl, downloadUrl } = item;
  const isVideo = kind === 'video';
  const videoPreviewUrl = isVideo && item.filename ? downloadUrl : undefined;
  const handleTileClick = onClick || (() => onPreview?.(item));

  return (
    <div
      className={`group relative min-w-0 ${aspectClass} rounded-lg overflow-hidden bg-port-bg border transition-colors ${
        selected ? 'border-port-accent ring-2 ring-port-accent/60' : 'border-port-border/60 hover:border-port-accent/70'
      }`}
    >
      <button
        type="button"
        onClick={() => handleTileClick(item)}
        aria-label={prompt || `Preview ${isVideo ? 'video' : 'image'}`}
        title={prompt || undefined}
        disabled={disabled}
        className="block w-full h-full focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-port-accent disabled:cursor-not-allowed disabled:opacity-40"
      >
        {previewUrl || videoPreviewUrl ? (
          <MediaImage
            src={thumbnailUrl || previewUrl}
            fallbackSrc={kind === 'image' ? previewUrl : undefined}
            fallbackVideoSrc={videoPreviewUrl}
            assetSrc={isVideo ? videoPreviewUrl : previewUrl}
            alt={prompt || (isVideo ? 'Generated video thumbnail' : 'Generated image')}
            className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
            loading="lazy"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-gray-600">
            {isVideo ? <Film className="w-8 h-8" /> : <ImageIcon className="w-8 h-8" />}
          </div>
        )}
      </button>

      {selectionLabel != null && (
        <div className="absolute top-1.5 left-1.5 w-5 h-5 rounded-full bg-port-accent text-white text-[10px] font-bold flex items-center justify-center pointer-events-none">
          {selectionLabel}
        </div>
      )}

      {isVideo && (
        <span
          className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded port-media-overlay port-media-overlay-item text-[10px] font-medium inline-flex items-center gap-1 pointer-events-none"
          aria-hidden="true"
        >
          <Film className="w-3 h-3" />
        </span>
      )}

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
            <span className={`w-7 h-7 rounded-full flex items-center justify-center port-media-overlay-item ${starred ? 'bg-port-warning/90 text-black' : 'port-media-overlay-strong text-port-text-muted'}`}>
              <Star className={`w-3.5 h-3.5 ${starred ? 'fill-current' : ''}`} />
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

export default memo(MediaGalleryTile);
