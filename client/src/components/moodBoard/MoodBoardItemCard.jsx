import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Clapperboard, ExternalLink, FileText, Film, GalleryHorizontal, ImageIcon, Paintbrush, Pencil, Play, ScanEye, Trash2, Wand2,
} from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import LimitedTextarea from '../ui/LimitedTextarea.jsx';
import OverflowMenu from '../ui/OverflowMenu';
import MediaImage from '../MediaImage';
import MoodBoardPinPrompt from './MoodBoardPinPrompt';
import { moodBoardItemSrc, moodBoardItemVideoSrc, moodBoardItemAnalysisSource } from '../../lib/moodBoardItemSrc';
import { isMoodBoardItemAnalyzed, moodBoardItemPrompt, moodBoardItemSendLinks } from '../../lib/moodBoardAnalysis';
import { isMoodBoardPromptCaption } from '../../../../server/lib/moodBoardStyleContext.js';
import { isHttpUrl } from '../../lib/urlNormalize';

const CAPTION_LIMIT = 10000;
const QUICK_FRAMES = 4;
// The gallery thumbnail's short side is 512 px; a picture shown larger than about that uses the 1920 px cover, so it stays sharp.
const THUMBNAIL_REACH = 576;

const focusWithoutScroll = (element) => element?.focus({ preventScroll: true });

function PinCaptionField({ caption, onSave, onClose, returnFocusRef }) {
  const fieldRef = useRef(null);
  const discardRef = useRef(false);
  const [draft, setDraft] = useState(caption);
  useEffect(() => { fieldRef.current?.focus({ preventScroll: true }); }, []);
  return (
    <LimitedTextarea
      autoSize
      ref={fieldRef}
      aria-label="Item caption"
      value={draft}
      placeholder="Add a caption…"
      limit={CAPTION_LIMIT}
      rows={1}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        discardRef.current = true;
        returnFocusRef.current?.focus({ preventScroll: true });
        onClose();
      }}
      onBlur={async (event) => {
        if (discardRef.current) return;
        const next = event.target.value.trim();
        // A failed save keeps the field and its draft.
        if (next === caption || await onSave(next)) onClose();
      }}
      className="mt-1 block w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-1.5 text-xs text-port-text outline-none focus:border-port-accent"
    />
  );
}

/** A note's text. One that is longer than its place in the row fades at the end, scrolls, and takes keyboard focus. */
function PinNote({ text, name }) {
  const ref = useRef(null);
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => { setScrolls(ref.current.scrollHeight > ref.current.clientHeight + 1); });
  return (
    // The floated gap keeps the first line clear of the menu button.
    <div
      ref={ref}
      {...(scrolls ? { role: 'group', 'aria-label': name, tabIndex: 0 } : {})}
      className={`min-h-0 overflow-y-auto whitespace-pre-wrap p-3 text-sm text-port-text before:float-right before:h-5 before:w-7 before:content-[''] focus-visible:-outline-offset-2! ${scrolls ? 'pb-8 [mask-image:linear-gradient(#000_calc(100%-2rem),transparent)]' : ''}`}
    >
      {text}
    </div>
  );
}

function PinStatus({ children }) {
  return (
    <div role="status" className="port-media-overlay absolute inset-x-0 bottom-0 flex items-center justify-center gap-1.5 py-1.5 text-xs">
      <Paintbrush className="h-3.5 w-3.5 animate-pulse" aria-hidden="true" /> {children}
    </div>
  );
}

function MoodBoardItemCard({
  item, position, width, height, markAnalyzed, playing, extracting, rendering, onShape,
  onPlay, onPreview, onUpdateText, onRemove, onExtractFrames, onPickFrames, onRender, onAnalyze,
}) {
  const [editing, setEditing] = useState(null); // 'caption' | 'prompt' | 'remove'
  const pinRef = useRef(null);
  const menuRef = useRef(null);
  const removing = editing === 'remove';
  const close = () => setEditing(null);

  const src = moodBoardItemSrc(item);
  const videoSrc = moodBoardItemVideoSrc(item);
  const analyzed = isMoodBoardItemAnalyzed(item);
  // Older pins keep a copy of their prompt as the caption; that is not a caption of its own.
  const caption = isMoodBoardPromptCaption(item) ? '' : item.caption?.trim() || '';
  const prompt = analyzed || item.prompt?.trim() ? moodBoardItemPrompt(item) : '';
  const isNote = item.type === 'text';
  const queued = isNote && item.render?.status === 'queued';

  // Says what the pin shows: its caption, else the start of the prompt that describes the picture.
  const about = (caption || (isNote ? item.text : prompt) || '').trim().replace(/\s+/g, ' ');
  const shortAbout = about.length > 60 ? `${about.slice(0, 59)}…` : about;
  const itemName = `${isNote ? 'note' : item.type} ${position}${shortAbout ? ` (${shortAbout})` : ''}`;

  const sendLinks = moodBoardItemSendLinks(item);
  const actions = [
    { id: 'caption', label: caption ? 'Edit caption' : 'Add caption', icon: Pencil, onSelect: () => setEditing('caption') },
    prompt && { id: 'prompt', label: 'Prompt text', icon: FileText, onSelect: () => setEditing('prompt') },
    isNote && { id: 'render', label: queued ? 'Rendering…' : 'Render as image', icon: Paintbrush, disabled: rendering || queued, onSelect: () => onRender(item.id) },
    sendLinks.textToImage && { id: 'text-to-image', label: 'Text to image', icon: ImageIcon, to: sendLinks.textToImage },
    sendLinks.imageToImage && { id: 'image-to-image', label: 'Image to image', icon: Wand2, to: sendLinks.imageToImage },
    sendLinks.video && { id: 'video', label: sendLinks.imageToImage ? 'Send to video' : 'Text to video', icon: Film, to: sendLinks.video },
    moodBoardItemAnalysisSource(item) && { id: 'analyze', label: 'Prompt from media', icon: ScanEye, onSelect: () => onAnalyze(item.id) },
    videoSrc && { id: 'extract', label: `Extract ${QUICK_FRAMES} frames`, icon: Clapperboard, disabled: extracting, onSelect: () => onExtractFrames(item.id, QUICK_FRAMES) },
    videoSrc && { id: 'pick', label: 'Pick frames…', icon: GalleryHorizontal, onSelect: () => onPickFrames(item.id) },
    isHttpUrl(item.source) && { id: 'source', label: 'Visit source', icon: ExternalLink, href: item.source, external: true, title: item.source },
    { id: 'remove', label: 'Remove', icon: Trash2, tone: 'danger', onSelect: () => setEditing('remove') },
  ].filter(Boolean);

  const remove = async () => {
    close();
    if (!await onRemove(item.id)) return;
    const pin = pinRef.current;
    // Someone who has moved on keeps their place.
    if (!pin || (document.activeElement !== document.body && !pin.contains(document.activeElement))) return;
    // The pin after this one, else the one before it, else the empty board.
    focusWithoutScroll((pin.nextElementSibling ?? pin.previousElementSibling)?.querySelector('button') ?? pin.closest('section'));
  };

  const shortSide = width ? Math.min(width, height) * window.devicePixelRatio : 0;
  const picture = (
    <MediaImage
      thumbnail={shortSide <= THUMBNAIL_REACH}
      cover={shortSide > THUMBNAIL_REACH}
      src={src || undefined}
      // A synced video's poster can carry the sender's file name; this machine made `<stem>.jpg`.
      fallbackSrc={videoSrc ? moodBoardItemSrc({ ...item, imageUrl: null }) : undefined}
      fallbackVideoSrc={videoSrc || undefined}
      alt={prompt || caption}
      loading="lazy"
      onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => {
        if (naturalWidth && naturalHeight) onShape(src, naturalWidth / naturalHeight);
      }}
      className="h-full w-full object-contain"
    />
  );

  return (
    <li ref={pinRef} className="group @container/pin min-w-0 [&_button]:scroll-my-20" style={{ width }}>
      {/* A picture fills its place in the row; a note is as tall as its text, up to that height or about six lines. */}
      <div className="relative flex flex-col overflow-hidden rounded-md bg-port-card" style={isNote ? { minHeight: 88, maxHeight: Math.max(height ?? 0, 160) } : { height }}>
        {/* Nothing under the remove question can be seen, so nothing there takes focus. */}
        <div className={removing ? 'invisible contents' : 'contents'}>
          {isNote ? (
            <PinNote text={item.text} name={itemName} />
          ) : playing && videoSrc ? (
            // reference clips have no caption track
            <video ref={focusWithoutScroll} aria-label="Mood board video" src={videoSrc} poster={src || undefined} controls autoPlay playsInline className="h-full w-full bg-black object-contain" />
          ) : videoSrc ? (
            <button type="button" onClick={() => onPlay(item.id)} aria-label={`Play ${itemName}`} className="relative block h-full min-h-11 w-full min-w-11 focus-visible:-outline-offset-2!">
              {picture}
              <span className="port-media-overlay absolute left-1/2 top-1/2 flex h-9 w-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full">
                <Play className="ml-0.5 h-4 w-4" aria-hidden="true" />
              </span>
            </button>
          ) : src ? (
            <button type="button" onClick={() => onPreview(item.id)} aria-label={`Preview ${itemName}`} className="block h-full min-h-11 w-full min-w-11 cursor-zoom-in focus-visible:-outline-offset-2!">
              {picture}
            </button>
          ) : (
            <div className="flex h-full min-h-24 items-center justify-center text-port-text-muted"><ImageIcon className="h-8 w-8" aria-hidden="true" /></div>
          )}

          {analyzed && markAnalyzed ? (
            <span role="img" aria-label="Analyzed" title="Analyzed" data-testid="item-indicator-analyzed" className="port-media-overlay pointer-events-none absolute left-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full">
              <ScanEye className="h-3 w-3" aria-hidden="true" />
            </span>
          ) : null}
          {queued ? <PinStatus>Rendering…</PinStatus> : extracting ? <PinStatus>Extracting frames…</PinStatus> : null}

          <div className="absolute right-0 top-0 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100 has-[[aria-expanded=true]]:opacity-100">
            <OverflowMenu
              label={`Actions for ${itemName}`}
              items={actions}
              triggerRef={menuRef}
              triggerClassName="relative isolate flex h-11 w-11 items-center justify-center text-port-text before:absolute before:inset-2.5 before:-z-10 before:rounded-full before:bg-port-card/85 hover:before:bg-port-card pointer-fine:before:inset-2 focus-visible:-outline-offset-2!"
            />
          </div>
        </div>

        {removing ? (
          <div className="absolute inset-0 z-10 flex items-center justify-center overflow-y-auto bg-port-card p-1 @max-[6rem]/pin:p-0">
            <InlineConfirmRow
              question="Remove this item?"
              stacked
              autoFocus
              dismissOnEscape
              returnFocusRef={menuRef}
              aria-label="Remove this mood board item?"
              confirmText="Remove"
              onConfirm={remove}
              onCancel={close}
              className="w-full max-w-52 text-center [&>div]:grid-cols-1 @[11rem]/pin:[&>div]:grid-cols-2 @max-[8rem]/pin:p-1 @max-[8rem]/pin:[&_button]:px-0"
            />
          </div>
        ) : null}
      </div>

      {editing === 'caption' ? (
        <PinCaptionField caption={caption} onSave={(text) => onUpdateText(item, 'caption', text)} onClose={close} returnFocusRef={menuRef} />
      ) : caption ? (
        // The menu's "Edit caption" is the keyboard path, so the wall keeps two tab stops per pin.
        <button type="button" tabIndex={-1} title={caption} onClick={() => setEditing('caption')} className="mt-1 block w-full px-0.5 text-left text-xs leading-4 text-port-text-muted hover:text-port-text">
          <span className="line-clamp-2 break-words">{caption}</span>
        </button>
      ) : null}
      {isNote && item.render?.status === 'failed' ? (
        <details className="mt-1 text-xs text-port-error">
          <summary className="cursor-pointer">Render failed</summary>
          <p className="break-words">{item.render.error || 'No reason was reported.'}</p>
        </details>
      ) : null}
      {editing === 'prompt' ? (
        <MoodBoardPinPrompt
          prompt={prompt}
          label={analyzed ? 'Analyzed prompt' : 'Item prompt'}
          limit={analyzed ? 8000 : 16000}
          onSave={(text) => onUpdateText(item, 'prompt', text)}
          onClose={close}
        />
      ) : null}
    </li>
  );
}

export default memo(MoodBoardItemCard);
