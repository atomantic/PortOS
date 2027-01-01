import { memo, Suspense, useEffect, useId, useRef, useState } from 'react';
import { Trash2, Download, Film, Image as ImageIcon, Sparkles, Eye, EyeOff, Maximize2, Smartphone, Wand2, Star, MessageSquare, Pencil, Box, Timer, ThumbsUp, ThumbsDown, Copy, FolderPlus, LayoutGrid, Layers, Library, ScanEye } from '../icons';
import MediaImage from '../MediaImage';
import AddToCollectionMenu from './AddToCollectionMenu';
import MediaHostsChip from './MediaHostsChip';
import MediaUsageChip from './MediaUsageChip';
import UnusedNote from './unused/UnusedNote';
import PinToMoodBoardMenu from './PinToMoodBoardMenu';
import { AssetReferenceFeedback, useAssetReferenceCopy } from './AssetReferenceActions.jsx';
import { isAssembledVideo } from '../../../../server/lib/video/assembledVideo.js';
import { mediaRecordRef, resolveMoodBoardPin } from './mediaDetail.js';
import MediaDeleteConfirm from './MediaDeleteConfirm';
import MediaPendingDeleteNotice from './MediaPendingDeleteNotice';
import OverflowMenu from '../ui/OverflowMenu.jsx';
import { formatVideoDuration, loraDisplayName, mediaDisplayText, videoDisplayDuration } from './normalize';
import { formatBytes, formatDateTime, formatDurationMs } from '../../lib/formatters';
import { assetDownloadUrl } from '../../lib/standaloneDownload.js';
import { isLowResVideo } from '../../lib/videoResolution.js';
import { tileAriaLabel } from './tileAriaLabel';
import HiddenMark from './HiddenMark';
import { lazyWithReload } from '../../lib/lazyWithReload';

const ImageCatalogMapsDialog = lazyWithReload(() => import('./ImageCatalogMapsDialog'));

const PRIMARY_BTN = 'min-h-[44px] min-w-0 flex-1 px-2.5 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5';

const TONE = {
  accent: 'bg-port-accent/20 hover:bg-port-accent/40 text-port-accent',
  success: 'bg-port-success/20 hover:bg-port-success/40 text-port-success',
  purple: 'bg-port-accent-2/20 hover:bg-port-accent-2/40 text-port-accent-2-text',
  neutral: 'bg-port-border hover:bg-port-border/70 text-port-text',
  danger: 'bg-port-error/20 hover:bg-port-error/40 text-port-error',
};

function PrimaryCardAction({ tone, icon: Icon, label, title, ariaLabel, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={ariaLabel}
      className={`${PRIMARY_BTN} ${tone}`}
    >
      <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span className="whitespace-nowrap">{label}</span>
    </button>
  );
}

// Single source of truth for MediaCard create actions. `placement` splits the
// primary create action onto the card ('card') and the rest into OverflowMenu
// ('menu') so no action is defined twice.
export function buildCreateActions(item, isVideo, {
  onRemix, onSendToImage, onSendToVideo, onSendTo3d, onAnnotate,
  onContinue, onFinish, finishTitle, onUpscale, onMakeVertical, onToggleVerticalPicker, onOpenCatalogMaps,
}) {
  return [
    !isVideo && onRemix && {
      key: 'remix', placement: 'card', group: 'Create', tone: TONE.accent, icon: Sparkles, label: 'Remix',
      title: 'Reuse prompt and settings', onClick: () => onRemix(item),
    },
    isVideo && onContinue && {
      key: 'continue', placement: 'card', group: 'Create', tone: TONE.accent, icon: ImageIcon, label: 'Continue',
      title: 'Use last frame as Image Gen source', onClick: () => onContinue(item),
    },
    !isVideo && onSendToImage && {
      key: 'i2i', placement: 'menu', group: 'Create', icon: Wand2, label: 'Send to image-to-image',
      title: 'Open this image in Image Gen as the image-to-image source',
      onClick: () => onSendToImage(item),
    },
    !isVideo && onSendToVideo && {
      key: 'video', placement: 'menu', group: 'Create', icon: Film, label: 'Send to Video',
      title: 'Send to Video', onClick: () => onSendToVideo(item),
    },
    !isVideo && onSendTo3d && {
      key: '3d', placement: 'menu', group: 'Create', icon: Box, label: 'Send to 3D',
      title: 'Send this image to the 3D page to generate a mesh',
      onClick: () => onSendTo3d(item),
    },
    !isVideo && onOpenCatalogMaps && {
      key: 'depth-map', placement: 'menu', group: 'Create', icon: Layers, label: 'Create depth map…',
      title: 'Make a depth map from this image with Depth Anything or an image model',
      onClick: () => onOpenCatalogMaps('depth'),
    },
    !isVideo && onOpenCatalogMaps && {
      key: 'normal-map', placement: 'menu', group: 'Create', icon: Layers, label: 'Create normal map…',
      title: 'Make a normal map from this image with an image model',
      onClick: () => onOpenCatalogMaps('normals'),
    },
    !isVideo && onAnnotate && {
      key: 'draw', placement: 'menu', group: 'Create', icon: Pencil, label: 'Annotate image',
      title: 'Annotate (draw over this image)', onClick: () => onAnnotate(item),
    },
    isVideo && onFinish && {
      key: 'finish', placement: 'menu', group: 'Create', icon: Sparkles, label: 'Finish',
      title: finishTitle, onClick: () => onFinish(item),
    },
    isVideo && onUpscale && !item.upscaledFrom && {
      key: 'upscale', placement: 'menu', group: 'Create', icon: Maximize2, label: 'Upscale 2×',
      title: 'Upscale 2×', onClick: () => onUpscale(item),
    },
    isVideo && onMakeVertical && !item.verticalFrom && {
      key: 'vertical', placement: 'menu', group: 'Create', icon: Smartphone, label: 'Make vertical',
      title: 'Make a vertical copy (blurred fill)', onClick: onToggleVerticalPicker,
    },
    isVideo && onRemix && !isAssembledVideo(item) && {
      key: 'remix', placement: 'menu', group: 'Create', icon: Sparkles, label: 'Remix',
      title: 'Reuse prompt and settings', onClick: () => onRemix(item),
    },
  ].filter(Boolean);
}

function buildReferenceAndFileActions(item, {
  refCopy, showCollectionMenu, showMoodBoardMenu, canPinMoodBoard, onOpenCatalogMaps,
  onOpenCollection, onOpenMoodBoard, onToggleHidden, canDelete, onArmDelete,
}) {
  return [
    refCopy.canCopyId && {
      key: 'copy-id', placement: 'menu', group: 'Reference', icon: Copy, label: 'Copy ID',
      disabled: refCopy.working, onClick: () => refCopy.copy('ID'),
    },
    refCopy.canCopyUrl && {
      key: 'copy-url', placement: 'menu', group: 'Reference', icon: Copy, label: 'Copy URL',
      disabled: refCopy.working, onClick: () => refCopy.copy('URL'),
    },
    onOpenCatalogMaps && {
      key: 'catalog', placement: 'menu', group: 'Reference', icon: Library, label: 'Catalog item…',
      title: 'See or change the catalog items that hold this image, and its 3D maps',
      onClick: () => onOpenCatalogMaps('catalog'),
    },
    showCollectionMenu && {
      key: 'collection', placement: 'menu', group: 'File', icon: FolderPlus, label: 'Add to collection',
      onClick: onOpenCollection,
    },
    showMoodBoardMenu && canPinMoodBoard && {
      key: 'mood-board', placement: 'menu', group: 'File', icon: LayoutGrid, label: 'Pin to mood board',
      onClick: onOpenMoodBoard,
    },
    item.downloadUrl && {
      key: 'download', placement: 'menu', group: 'File', icon: Download, label: 'Download',
      title: 'Download', href: assetDownloadUrl(item.downloadUrl), download: true,
    },
    onToggleHidden && {
      key: 'hide', placement: 'menu', group: 'File',
      icon: item.hidden ? EyeOff : Eye,
      label: item.hidden ? 'Unhide' : 'Hide',
      title: item.hidden ? 'Unhide (show it in Media History again)' : 'Hide (find it again under Hidden in Media History)',
      onClick: () => onToggleHidden(item),
    },
    canDelete && {
      key: 'delete', placement: 'menu', group: 'File', icon: Trash2, label: 'Delete',
      title: 'Delete', tone: 'danger', onClick: onArmDelete,
    },
  ].filter(Boolean);
}

function toOverflowMenuItem(action) {
  const base = { id: action.key, label: action.label, icon: action.icon, title: action.title, tone: action.tone, group: action.group };
  if (action.href) return { ...base, href: action.href, download: action.download };
  return { ...base, disabled: action.disabled, onSelect: action.onClick };
}

function MediaCardTile({ item, isVideo, prompt, disabled, onClick, onPreview, pressed, selectionOrderId }) {
  const { kind, previewUrl, thumbnailUrl, downloadUrl } = item;
  const videoPreviewUrl = isVideo && item.filename ? downloadUrl : undefined;
  const handleTileClick = onClick || (() => onPreview?.(item));
  return (
    <button
      type="button"
      // Shift extends a selection; without this the browser also marks the text in between.
      onMouseDown={(event) => { if (onClick && event.shiftKey) event.preventDefault(); }}
      onClick={(event) => handleTileClick(item, event)}
      aria-label={tileAriaLabel(onClick ? 'Select' : 'Preview', isVideo ? 'video' : 'image', prompt)}
      aria-pressed={pressed}
      aria-describedby={selectionOrderId}
      disabled={disabled}
      className="block w-full h-full disabled:cursor-not-allowed disabled:opacity-40"
    >
      {previewUrl || videoPreviewUrl ? (
        <MediaImage thumbnail src={thumbnailUrl || previewUrl} fallbackSrc={kind === 'image' ? previewUrl : undefined}
          fallbackVideoSrc={videoPreviewUrl} assetSrc={isVideo ? videoPreviewUrl : previewUrl}
          alt={prompt} className="w-full h-full object-cover" loading="lazy" />
      ) : (
        <div className="w-full h-full flex items-center justify-center text-port-text-subtle">
          {isVideo ? <Film className="w-10 h-10" /> : <ImageIcon className="w-10 h-10" />}
        </div>
      )}
    </button>
  );
}

function MediaCardOverlays({ item, itemName, selectionLabel, selectionOrderId, onToggleStar, starred, rating, hasNote, marksHidden, cornerControl }) {
  return (
    <>
      {selectionLabel != null && (
        <div id={selectionOrderId} aria-hidden="true" className="absolute top-1.5 left-1.5 w-5 h-5 rounded-full bg-port-accent text-port-on-accent text-[10px] font-bold flex items-center justify-center pointer-events-none">
          <span className="sr-only">Selection order </span>
          {selectionLabel}
        </div>
      )}
      {(onToggleStar || starred || hasNote || rating || (marksHidden && item.hidden)) && (
        <div className="absolute bottom-1.5 left-1.5 flex items-center gap-1 pointer-events-none">
          {onToggleStar && (
            <button
              type="button"
              onClick={() => onToggleStar(item)}
              className="pointer-events-auto min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full"
              title="Favorite"
              aria-label={itemName('Favorite')}
              aria-pressed={starred}
            >
              {/* The hit target stays 44px; the disc is smaller so a favorite
                  doesn't cover the render the way a full circle did. */}
              <span className={`w-7 h-7 rounded-full flex items-center justify-center port-media-overlay-item ${starred ? 'bg-port-warning text-port-on-warning' : 'port-media-overlay-strong text-port-text-muted'}`}>
                <Star className={`w-3.5 h-3.5 ${starred ? 'fill-current' : ''}`} />
              </span>
            </button>
          )}
          {rating && (
            <span
              className={`pointer-events-auto p-1 rounded-full ${rating === 'good' ? 'bg-port-success text-port-on-success' : 'bg-port-error text-port-on-error'}`}
              title={rating === 'good' ? 'Rated good' : 'Rated bad'}
              role="img"
              aria-label={rating === 'good' ? 'Rated good' : 'Rated bad'}
            >
              {rating === 'good' ? <ThumbsUp className="w-3 h-3" aria-hidden="true" /> : <ThumbsDown className="w-3 h-3" aria-hidden="true" />}
            </span>
          )}
          {hasNote && (
            <span
              className="pointer-events-auto p-1 rounded-full bg-port-accent text-port-on-accent"
              title="Has note"
              role="img"
              aria-label="Has note"
            >
              <MessageSquare className="w-3 h-3" aria-hidden="true" />
            </span>
          )}
          {marksHidden && item.hidden && <HiddenMark />}
        </div>
      )}
      {/* The container is click-through so the tile stays clickable behind it,
          but each badge takes pointer events back — a `title` tooltip needs
          them, and these badges are the only thing explaining "frame". */}
      <div className={`absolute right-1.5 flex flex-col items-end gap-0.5 pointer-events-none ${cornerControl ? 'top-10 pointer-coarse:top-14' : 'top-1.5'}`}>
        {[
          item.verification?.verdict === 'pass' && { label: '✓ verified', cls: 'bg-port-success text-port-on-success', title: item.verification.summary || 'Verified clean' },
          item.verification?.verdict === 'fail' && { label: '⚠ defect', cls: 'bg-port-error text-port-on-error', title: item.verification.summary || 'Defect detected' },
          item.verification?.overridden && { label: 'override', cls: 'bg-port-accent-2 text-port-on-accent-2', title: item.verification.overrideNotes || 'Operator override' },
          item.stitchedFrom && { label: 'stitched', cls: 'bg-port-success text-port-on-success' },
          item.upscaledFrom && { label: '2×', cls: 'bg-port-accent text-port-on-accent' },
          item.trimmedFrom && { label: 'trimmed', cls: 'bg-port-border text-port-text', title: 'Starts at a later frame of another clip' },
          item.handheldFrom && { label: 'handheld', cls: 'bg-port-border text-port-text', title: 'Another clip re-shot with handheld camera motion' },
          item.extractedFromVideoId && { label: 'frame', cls: 'bg-port-warning text-port-on-warning', title: 'Extracted from video' },
        ].filter(Boolean).map((b) => (
          <span key={b.label} title={b.title} className={`pointer-events-auto text-[9px] px-1 py-0.5 rounded ${b.cls}`}>{b.label}</span>
        ))}
      </div>
    </>
  );
}

function MediaCardMetadata({ item, isVideo, hosts, usages, hideActions }) {
  const { modelId } = item;
  const madeAt = formatDateTime(item.createdAt, null);
  const durationSec = isVideo ? videoDisplayDuration(item) : null;
  // Assembled cuts and uploads/downloads without frame metadata show their duration; generated clips keep frames/fps.
  const lengthChips = isAssembledVideo(item)
    ? [formatVideoDuration(durationSec)]
    : (item.numFrames || item.fps)
      ? [item.numFrames && `${item.numFrames}f`, item.fps && `${item.fps}fps`]
      : [formatVideoDuration(durationSec)];
  return (
    <>
      <div className="flex flex-wrap gap-1 text-[9px]">
        {modelId && <span className="px-1.5 py-0.5 bg-port-accent/20 text-port-accent rounded">{modelId}</span>}
        {item.width && <span className="px-1.5 py-0.5 bg-port-border text-port-text-muted rounded">{item.width}×{item.height}</span>}
        {isVideo && isLowResVideo(item) && (
          <span title="Under 720p: upscale it before a 1080p render" className="px-1.5 py-0.5 bg-port-warning/20 text-port-warning rounded">low-res</span>
        )}
        {item.steps && <span className="px-1.5 py-0.5 bg-port-border text-port-text-muted rounded">{item.steps}st</span>}
        {lengthChips.filter(Boolean).map((text) => (
          <span key={text} className="px-1.5 py-0.5 bg-port-border text-port-text-muted rounded">{text}</span>
        ))}
        {madeAt && <span title="Made" className="px-1.5 py-0.5 bg-port-border text-port-text-muted rounded">{madeAt}</span>}
        {item.fileSizeBytes != null && (
          <span title="Original file size" className="px-1.5 py-0.5 bg-port-border text-port-text-muted rounded">{formatBytes(item.fileSizeBytes)}</span>
        )}
        {item.seed != null && <span className="px-1.5 py-0.5 bg-port-border text-port-text-muted rounded">seed {item.seed}</span>}
        {/* How long this render took, once the queue picked it up (see the
            renderMs contract in normalize.js). Absent renders no chip at all,
            rather than a placeholder, so the row stays scannable. */}
        {item.renderMs != null && (
          <span
            title="Render time — measured from when the queue started this job, so it excludes queue wait"
            className="px-1.5 py-0.5 bg-port-border text-port-text-muted rounded inline-flex items-center gap-0.5"
          >
            <Timer className="w-2.5 h-2.5" aria-hidden="true" />{formatDurationMs(item.renderMs)}
          </span>
        )}
        <MediaHostsChip entry={hosts} disabled={hideActions} />
        {!item.raw?.unused && <MediaUsageChip usages={usages} />}
      </div>
      {item.raw?.unused && <UnusedNote places={item.raw.unused} />}
      {Array.isArray(item.loraNames) && item.loraNames.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 text-[9px]" title={item.loraNames.map(loraDisplayName).join(', ')}>
          <Wand2 className="w-2.5 h-2.5 text-port-accent-2-text shrink-0" />
          {item.loraNames.slice(0, 2).map((fn) => (
            <span key={fn} className="px-1.5 py-0.5 bg-port-accent-2/20 text-port-accent-2-text rounded truncate max-w-[120px]">
              {loraDisplayName(fn)}
            </span>
          ))}
          {item.loraNames.length > 2 && (
            <span className="px-1.5 py-0.5 bg-port-accent-2/20 text-port-accent-2-text rounded">+{item.loraNames.length - 2}</span>
          )}
        </div>
      )}
    </>
  );
}

// Single card used everywhere a generated image/video appears in a grid:
// the Image Gen page's recent gallery, the Video Gen page's recent renders,
// and the Media History tab. Action visibility is opt-in — pass only the
// callbacks you want rendered. Remix is offered for both kinds (callers
// dispatch by `item.kind`). Image-only actions (send-to-video, i2i, 3d) and
// video-only actions (continue, finish) are auto-hidden when the kind doesn't
// match. `onFinish` is passed only for a draft the caller already resolved a
// delivery model for (see client/src/lib/videoFinish.js) — an image-conditioned
// or legacy record gets no Finish button rather than a disabled one.
function MediaCard({
  item,
  onPreview,
  onClick, // overrides preview when set (e.g. stitch mode toggling selection)
  onRemix,
  onSendToImage,
  onSendToVideo,
  onSendTo3d,
  onContinue,
  onFinish,
  finishTitle = 'Re-render this draft on its delivery model',
  onUpscale,
  onMakeVertical,
  onDelete,
  // A delete waiting on the peer that owns this row (`item.pendingDelete`):
  // the card says where it waits and offers to withdraw it instead of Delete.
  onCancelPendingDelete,
  pendingPeerName = null,
  onToggleHidden,
  marksHidden = false, // a list of visible and hidden items tells the hidden ones apart
  cornerControl = false, // the page draws a button or check over the top right corner, so the badges start below it
  selectionLabel = null, // e.g. "1", "2" — shown as the stitch order badge
  selected, // Toggle callers pass a boolean. One-shot pickers omit it.
  disabled = false,
  hideActions = false,
  showCollectionMenu = true,
  showMoodBoardMenu = true,
  // Catalog links and depth/normal maps for a local image (#25731).
  showCatalogMaps = true,
  starred = false,
  rating = null,
  hasNote = false,
  onToggleStar,
  onAnnotate,
  onAnalyzePrompt,
  canAnalyzePrompt = true,
  retainLookups,
  // Holders entry from useMediaAnnotations' getCardProps (useMediaHolders):
  // where the render lives when another machine holds it too.
  hosts = null,
  // Records using this file (useMediaUsages via getCardProps). A used file's
  // delete lists them and asks for Delete anyway, which calls
  // `onDelete(item, { force: true })`.
  usages = null,
}) {
  useEffect(() => retainLookups?.(item.key), [retainLookups, item.key]);
  const { kind, downloadUrl } = item;
  // A title names a video that has no prompt (upload/download); it is display-only.
  const prompt = mediaDisplayText(item);
  const isVideo = kind === 'video';
  // Names each card's buttons, so two cards in a grid never read alike.
  const itemName = (verb) => tileAriaLabel(verb, isVideo ? 'video' : 'image', prompt || item.filename);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [pickingVertical, setPickingVertical] = useState(false);
  const [activePicker, setActivePicker] = useState(null);
  const [catalogMapsFocus, setCatalogMapsFocus] = useState(null);
  const onOpenCatalogMaps = showCatalogMaps && !isVideo && item.filename ? setCatalogMapsFocus : undefined;
  const overflowTriggerRef = useRef(null);
  const selectionOrderId = useId();
  const pendingDelete = Boolean(item.pendingDelete);
  const canDelete = Boolean(onDelete) && !pendingDelete;
  const canPinMoodBoard = Boolean(resolveMoodBoardPin(item));
  const refCopy = useAssetReferenceCopy({ assetId: mediaRecordRef(item), url: item.filename ? downloadUrl : null });

  const allActions = [
    ...buildCreateActions(item, isVideo, {
      onRemix, onSendToImage, onSendToVideo, onSendTo3d, onAnnotate,
      onContinue, onFinish, finishTitle, onUpscale, onMakeVertical,
      onToggleVerticalPicker: () => setPickingVertical((open) => !open),
      onOpenCatalogMaps,
    }),
    ...(onAnalyzePrompt && canAnalyzePrompt && mediaRecordRef(item) && !pendingDelete ? [{
      key: 'analyze-prompt', placement: 'menu', group: 'Reference', icon: ScanEye, label: 'Analyze prompt',
      onClick: () => onAnalyzePrompt(item),
    }] : []),
    ...buildReferenceAndFileActions(item, {
      refCopy,
      showCollectionMenu,
      showMoodBoardMenu,
      canPinMoodBoard,
      onOpenCatalogMaps,
      onOpenCollection: () => setActivePicker('collection'),
      onOpenMoodBoard: () => setActivePicker('mood-board'),
      onToggleHidden,
      canDelete,
      onArmDelete: () => setConfirmingDelete(true),
    }),
  ];
  const cardActions = allActions.filter((action) => action.placement === 'card');
  const menuItems = allActions.filter((action) => action.placement === 'menu').map(toOverflowMenuItem);

  return (
    <div className={`min-w-0 bg-port-card border rounded-xl ${selected ? 'border-port-accent' : 'border-port-border'}`}>
      {/* The tile is a button, so the star toggle cannot live inside it — a
          <button> nested in a <button> is invalid HTML and keeps the inner
          control out of the tab order. Tile and overlays are siblings in this
          positioned wrapper instead, with the overlays click-through so the
          tile stays clickable behind them. */}
      <div className="relative aspect-square rounded-t-xl overflow-hidden bg-port-bg">
        <MediaCardTile
          item={item}
          isVideo={isVideo}
          prompt={prompt}
          disabled={disabled}
          onClick={onClick}
          onPreview={onPreview}
          pressed={onClick && selected !== undefined ? Boolean(selected) : undefined}
          selectionOrderId={onClick && selected && selectionLabel != null ? selectionOrderId : undefined}
        />
        <MediaCardOverlays item={item} itemName={itemName} selectionLabel={selectionLabel} selectionOrderId={selectionOrderId} onToggleStar={onToggleStar} starred={starred} rating={rating} hasNote={hasNote} marksHidden={marksHidden} cornerControl={cornerControl} />
      </div>
      <div className="p-2 space-y-1.5">
        <p className="text-[11px] text-port-text line-clamp-2" title={prompt}>{prompt}</p>
        <MediaCardMetadata item={item} isVideo={isVideo} hosts={hosts} usages={usages} hideActions={hideActions} />
        <MediaPendingDeleteNotice
          item={item}
          peerName={pendingPeerName}
          onCancel={hideActions ? undefined : onCancelPendingDelete}
        />
        {!hideActions && confirmingDelete && canDelete && (
          <MediaDeleteConfirm
            item={item}
            usages={usages}
            onDelete={onDelete}
            onCancel={() => {
              setConfirmingDelete(false);
              requestAnimationFrame(() => overflowTriggerRef.current?.focus());
            }}
          />
        )}
        {!hideActions && pickingVertical && onMakeVertical && (
          <div role="group" aria-label="Vertical ratio" className="flex flex-wrap items-center gap-1 text-[11px]">
            <span className="text-port-text-muted">Make vertical:</span>
            {['9:16', '4:5', '1:1'].map((ratio) => (
              <button
                key={ratio}
                type="button"
                onClick={() => { setPickingVertical(false); onMakeVertical(item, ratio); }}
                className="min-h-[44px] px-2 rounded border border-port-border hover:bg-port-border/50 focus:outline-hidden focus-visible:ring-1 focus-visible:ring-port-accent"
              >
                {ratio}
              </button>
            ))}
          </div>
        )}
        {!hideActions && !confirmingDelete && (cardActions.length > 0 || menuItems.length > 0) && (
          <div className="space-y-1.5">
            <div role="group" aria-label="Card actions" className="flex items-center gap-1.5 pt-1 border-t border-port-border/70">
              {cardActions.map(({ key, ...action }) => (
                <PrimaryCardAction key={key} {...action} ariaLabel={itemName(action.label)} />
              ))}
              {menuItems.length > 0 && (
                <OverflowMenu
                  label={itemName('More actions for')}
                  items={menuItems}
                  triggerRef={overflowTriggerRef}
                  className={cardActions.length === 0 ? 'ml-auto' : 'shrink-0'}
                />
              )}
            </div>
            <AssetReferenceFeedback status={refCopy.status} manual={refCopy.manual} onDismiss={refCopy.dismiss} />
          </div>
        )}
        {!hideActions && showCollectionMenu && (
          <AddToCollectionMenu
            item={item}
            hideTrigger
            anchorRef={overflowTriggerRef}
            open={activePicker === 'collection'}
            onOpenChange={(open) => setActivePicker(open ? 'collection' : null)}
          />
        )}
        {!hideActions && showMoodBoardMenu && canPinMoodBoard && (
          <PinToMoodBoardMenu
            item={item}
            hideTrigger
            anchorRef={overflowTriggerRef}
            open={activePicker === 'mood-board'}
            onOpenChange={(open) => setActivePicker(open ? 'mood-board' : null)}
          />
        )}
        {!hideActions && catalogMapsFocus && (
          <Suspense fallback={null}>
            <ImageCatalogMapsDialog item={item} focus={catalogMapsFocus} onClose={() => setCatalogMapsFocus(null)} />
          </Suspense>
        )}
      </div>
    </div>
  );
}

// Gallery parents keep normalized item objects and action callbacks stable, so
// React's shallow prop comparison can skip the expensive thumbnail/layout tree.
export default memo(MediaCard);
