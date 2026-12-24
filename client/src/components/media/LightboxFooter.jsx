import { useEffect, useRef, useState } from 'react';
import { useInRouterContext } from '../../lib/router/index.js';
import { useExploreHref } from '../explorer/ExploreLink';
import useEscapeKey from '../../hooks/useEscapeKey.js';
import { assetDownloadUrl } from '../../lib/standaloneDownload.js';
import {
  Sparkles, Film, Image as ImageIcon, Download, Eraser, Wand2, Box, ScanEye, Aperture, Pencil, Trash2, Eye, EyeOff, ShieldCheck, Telescope, Maximize2, Scissors,
} from '../icons';
import VideoTrimControl from './VideoTrimControl';
import QuickImageEdit from './QuickImageEdit';
import AddToCollectionMenu from './AddToCollectionMenu';
import SharingDownloadButton from './SharingDownloadButton';
import PinToMoodBoardMenu from './PinToMoodBoardMenu';
import MediaDeleteConfirm from './MediaDeleteConfirm';
import OverflowMenu from '../ui/OverflowMenu.jsx';
import FooterAction from './FooterAction.jsx';
import ImageUpscalePlan from './LightboxImageUpscale.jsx';
import LightboxRegenControls from './LightboxRegenControls.jsx';
import { isAssembledVideo } from '../../../../server/lib/video/assembledVideo.js';
import { mediaRecordRef } from './mediaDetail';
import { runBusyAction } from './lightboxBusy.js';

const CLEAN_TOOLTIP = 'Resize-squeeze (CPU, no GPU): a downscale→upscale round-trip that removes the C2PA metadata chunk (via re-encode) and perturbs SynthID’s resolution-dependent carriers. Best-effort SynthID disruption — in testing it made OpenAI’s SynthID detector fail to return a positive, but it is detector-dependent and never a guaranteed removal. Saves a new image alongside the original.';

const ICON_BUTTON = 'min-h-[44px] min-w-[44px] flex items-center justify-center px-2 py-1.5 text-xs rounded';

// Video poster controls (Use this frame / Reset poster).
function PosterControls({ item, onPosterChange, getPlayhead }) {
  const [posterSaving, setPosterSaving] = useState(false);
  const [posterError, setPosterError] = useState(null);
  const savePoster = async (atSec) => {
    if (posterSaving) return;
    setPosterSaving(true);
    setPosterError(null);
    await onPosterChange(item, atSec).catch((error) => setPosterError(error.message)).finally(() => setPosterSaving(false));
  };
  return (
    <div className="w-full flex flex-wrap gap-2">
      <button type="button" disabled={posterSaving} onClick={() => savePoster(getPlayhead())}
        className="min-h-[44px] px-2 rounded bg-port-border text-white disabled:opacity-50">Use this frame as poster</button>
      <button type="button" disabled={posterSaving} onClick={() => savePoster(null)}
        className="min-h-[44px] px-2 rounded bg-port-border text-white disabled:opacity-50">Reset poster</button>
      {posterError && <p role="alert" className="text-port-error">{posterError}</p>}
    </div>
  );
}

export default function LightboxFooter({
  paneHidden = false, item, isVideo, usages, onClose, onScrollToVerification,
  onRefine, onPromptFrom, onRemix, onSendToImage, onSendToVideo, onSendTo3d, onContinue, onFilmLook,
  imageUpscale, onClean, onRemoveWatermark, onRegenerate, regenAvailable, regenBounds,
  onPosterChange, getPlayhead, onTrimClip, videoRef, onDelete, onToggleHidden,
  quickEditParams, onQuickEditQueued, quickEditReferenceChoices, children,
}) {
  const inRouter = useInRouterContext();
  const exploreHref = useExploreHref(item.filename);
  const moreTrigger = useRef(null);
  const editTrigger = useRef(null);
  const deleteTrigger = useRef(null);
  const panelRef = useRef(null);
  const returnFocus = useRef(null);
  const [panels, setPanels] = useState(null);
  const current = panels?.key === item.key ? panels : null;
  const active = current?.active;
  const [cleaning, setCleaning] = useState(false);
  const [removingWatermark, setRemovingWatermark] = useState(false);
  const [lightRegenerating, setLightRegenerating] = useState(false);
  const closePanel = () => {
    setPanels(previous => ({ ...previous, active: null }));
    returnFocus.current?.focus();
  };
  const togglePanel = (id, trigger = moreTrigger) => {
    if (active === id) {
      closePanel();
      return;
    }
    returnFocus.current = trigger.current;
    setPanels({ key: item.key, active: id, visited: { ...current?.visited, [id]: true } });
  };
  // A tool that marks its main field gets the focus there, so typing starts at once.
  useEffect(() => {
    if (active) (panelRef.current?.querySelector('[data-panel-focus]:not([disabled])') ?? panelRef.current)?.focus();
  }, [active]);
  // A hidden pane must not take the Escape that closes what covers it.
  useEscapeKey(Boolean(active) && !paneHidden, closePanel);

  const closeThenRun = (handler) => {
    onClose?.();
    handler(item);
  };
  const isImage = !isVideo;
  const hasImageFile = isImage && item.filename;
  const hasPrompt = Boolean(item.prompt) && item.prompt !== '(no prompt)';
  const canUpscale = hasImageFile && imageUpscale && item.fileSizeBytes > 0;
  const canRegenerate = isImage && onRegenerate && regenAvailable;
  const canLightRegenerate = isImage && onRegenerate && !regenAvailable && regenBounds?.lightAvailable;
  const canRemix = onRemix && !isAssembledVideo(item);
  const canTrim = isVideo && onTrimClip && item.id;
  const canShare = isVideo && item.id && item.previewUrl;
  const canSetPoster = isVideo && onPosterChange;
  const hasRecord = Boolean(item.filename || item.id);
  const canDelete = onDelete && !item.pendingDelete && hasRecord;
  const moreItems = [
    isImage && onSendToImage && { id: 'i2i', label: 'Send to i2i', icon: Wand2, onSelect: () => closeThenRun(onSendToImage) },
    isImage && onSendTo3d && { id: '3d', label: 'Send to 3D', icon: Box, onSelect: () => closeThenRun(onSendTo3d) },
    hasImageFile && inRouter && { id: 'explore', label: 'Explore', icon: Telescope, to: exploreHref, onNavigate: onClose },
    onFilmLook && { id: 'film-look', label: 'Film look', icon: Aperture, onSelect: onFilmLook },
    canUpscale && { id: 'upscale', label: 'Upscale 2×', icon: Maximize2, onSelect: () => togglePanel('upscale') },
    isImage && onClean && {
      id: 'clean', label: cleaning ? 'Cleaning…' : 'Clean image', icon: Eraser, title: CLEAN_TOOLTIP, disabled: cleaning,
      onSelect: runBusyAction({ item, onClose, busy: cleaning, setBusy: setCleaning, action: onClean }),
    },
    isImage && onRemoveWatermark && {
      id: 'watermark', label: removingWatermark ? 'Removing…' : 'Remove Gemini watermark sparkle',
      icon: Sparkles, disabled: removingWatermark,
      title: 'Reconstruct the corner containing the visible sparkle and save a new variant. The original is kept.',
      onSelect: runBusyAction({ item, onClose, busy: removingWatermark, setBusy: setRemovingWatermark, action: onRemoveWatermark }),
    },
    canRegenerate && { id: 'regen', label: 'Regenerate image to defeat SynthID watermark', icon: Wand2, onSelect: () => togglePanel('regen') },
    canLightRegenerate && {
      id: 'regen-light', label: lightRegenerating ? 'Processing…' : 'Light CPU regen to disrupt SynthID watermark',
      icon: Wand2, disabled: lightRegenerating,
      title: 'Creates a new variant. Install a local FLUX runner for a more reliable pass.',
      onSelect: runBusyAction({ item, onClose, busy: lightRegenerating, setBusy: setLightRegenerating,
        action: (it) => onRegenerate(it, { method: 'light' }) }),
    },
    onRefine && hasPrompt && { id: 'refine', label: 'Refine Prompt', icon: Sparkles, onSelect: onRefine },
    onPromptFrom && { id: 'prompt-from', label: hasPrompt ? 'Prompt from this' : 'Analyze prompt', icon: ScanEye, onSelect: onPromptFrom },
    hasImageFile && { id: 'verify', label: 'Verify', icon: ShieldCheck, onSelect: onScrollToVerification },
    canSetPoster && { id: 'poster', label: 'Set or reset poster', icon: ImageIcon, onSelect: () => togglePanel('poster') },
    canTrim && { id: 'trim', label: 'Trim clip', icon: Scissors, onSelect: () => togglePanel('trim') },
    canShare && { id: 'sharing', label: 'Download for sharing', icon: Download, onSelect: () => togglePanel('sharing') },
  ].filter(Boolean);

  const tools = [
    hasImageFile && {
      id: 'edit', title: 'Edit image',
      contents: <QuickImageEdit item={item}
        generateParams={quickEditParams} referenceChoices={quickEditReferenceChoices || []}
        onDone={(result, editInfo) => {
          closePanel();
          // A sent draft is spent: drop the form, in case the viewer stays open.
          setPanels(previous => ({ ...previous, visited: { ...previous.visited, edit: false } }));
          onClose?.();
          if (result) onQuickEditQueued?.(result, { item, instruction: editInfo?.instruction });
        }} />,
    },
    canUpscale && { id: 'upscale', title: 'Upscale 2×', contents: <ImageUpscalePlan filename={item.filename} /> },
    canRegenerate && {
      id: 'regen', title: 'Regenerate image',
      contents: <LightboxRegenControls item={item} onClose={onClose} onRegenerate={onRegenerate}
        open={active === 'regen'} regenBounds={regenBounds} />,
    },
    canSetPoster && {
      id: 'poster', title: 'Video poster',
      contents: <PosterControls item={item} onPosterChange={onPosterChange} getPlayhead={getPlayhead} />,
    },
    canTrim && {
      id: 'trim', title: 'Trim clip',
      contents: <VideoTrimControl videoRef={videoRef} fps={item.fps} sourceKey={item.key}
        onTrim={(range) => onTrimClip(item, range)} />,
    },
    canShare && { id: 'sharing', title: 'Sharing copy', contents: <SharingDownloadButton itemId={item.id} /> },
    active === 'delete' && canDelete && {
      id: 'delete', title: 'Delete media',
      contents: <MediaDeleteConfirm item={item} usages={usages} onDelete={onDelete} onCancel={closePanel} onNavigate={onClose} />,
    },
  ].filter(Boolean);

  return (
    // The two action rows stay pinned while the fields and open tools scroll.
    // A `short-viewport` leaves the fields too little room, so all scroll together.
    <div className="min-h-0 flex-1 flex flex-col overflow-hidden short-viewport:block short-viewport:overflow-y-auto">
      <div className="min-h-0 flex-1 overflow-y-auto p-3 space-y-3 text-xs short-viewport:overflow-visible">
        {children}
        {/* Keep opened tool state mounted while hidden so changing tools doesn't
            reset an in-flight request or restart it on re-open. */}
        {tools.map(({ id, title, contents }) => current?.visited[id] && (
          <section key={`${item.key}:${id}`} hidden={active !== id}
            ref={active === id ? panelRef : undefined} tabIndex={-1} aria-label={title}
            className="space-y-2 rounded border border-port-border bg-port-bg p-2">
            {id !== 'delete' && (
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-medium">{title}</h3>
                <button type="button" onClick={closePanel} aria-label={`Close ${title.toLowerCase()}`}
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center px-2 rounded bg-port-border hover:bg-port-border/70">Close</button>
              </div>
            )}
            {contents}
          </section>
        ))}
      </div>
      <footer className="shrink-0 grid gap-1 px-2 py-[3px] border-t border-port-border">
        {(canRemix || hasImageFile || (isImage && onSendToVideo) || (isVideo && onContinue) || moreItems.length > 0) && (
          <div className="flex gap-1">
            {canRemix && (
              <FooterAction tone="accent" onClick={() => closeThenRun(onRemix)}>
                <Sparkles className="size-3.5 shrink-0" /> Remix
              </FooterAction>
            )}
            {hasImageFile && (
              <FooterAction ref={editTrigger} active={active === 'edit'} aria-expanded={active === 'edit'}
                onClick={() => togglePanel('edit', editTrigger)}
                title="Describe a change and re-render this image with it, keeping everything else">
                <Pencil className="size-3.5 shrink-0" /> Edit
              </FooterAction>
            )}
            {isImage && onSendToVideo && (
              <FooterAction tone="success" onClick={() => closeThenRun(onSendToVideo)}>
                <Film className="size-3.5 shrink-0" /> Send to Video
              </FooterAction>
            )}
            {isVideo && onContinue && (
              <FooterAction tone="accent" onClick={() => closeThenRun(onContinue)}>
                <ImageIcon className="size-3.5 shrink-0" /> Continue
              </FooterAction>
            )}
            <OverflowMenu key={item.key} triggerRef={moreTrigger} label="More tools..." items={moreItems} />
          </div>
        )}
        <div className="flex items-center gap-1">
          {/* An item with no gallery record (such as a Blender film still) has nothing to add. */}
          {mediaRecordRef(item) && <AddToCollectionMenu item={item} size="md" />}
          <PinToMoodBoardMenu item={item} size="md" />
          <a href={assetDownloadUrl(item.downloadUrl)} download aria-label="Download"
            className={`${ICON_BUTTON} bg-port-border hover:bg-port-border/70 text-white`}>
            <Download className="w-3.5 h-3.5" />
          </a>
          {onToggleHidden && hasRecord && (
            <button type="button" onClick={() => onToggleHidden(item)}
              aria-label={item.hidden ? 'Unhide' : 'Hide'}
              title={item.hidden ? 'Unhide (show it in Media History again)' : 'Hide (find it again under Hidden in Media History)'}
              className={`${ICON_BUTTON} bg-port-border hover:bg-port-border/70 text-white`}>
              {item.hidden ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            </button>
          )}
          {canDelete && (
            <button type="button" ref={deleteTrigger} onClick={() => togglePanel('delete', deleteTrigger)}
              aria-label={active === 'delete' ? 'Close delete confirmation' : 'Delete'}
              title={active === 'delete' ? 'Close delete confirmation' : 'Delete'} aria-expanded={active === 'delete'}
              className={`${ICON_BUTTON} bg-port-error/20 hover:bg-port-error/40 text-port-error`}>
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}
