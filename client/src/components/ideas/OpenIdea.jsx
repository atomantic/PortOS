/** The open idea: a picture or clip in the shared lightbox, a tune or text in a reader, both with the same details. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { shouldIgnoreGlobalKey } from '../../lib/a11yKeyboard.js';
import { trackAudioUrl } from '../../services/apiTracks.js';
import { Link } from '../../lib/router/index.js';
import MarkdownOutput from '../cos/MarkdownOutput';
import { ChevronLeft, ChevronRight, X } from '../icons';
import MediaLightbox from '../media/MediaLightbox';
import { fetchMediaRecord, mergeMediaRecord } from '../media/mediaDetail';
import { normalizeImage } from '../media/normalize';
import Modal from '../ui/Modal';
import IdeaDetails, { IdeaReaction } from './IdeaDetails';
import IdeaDraftHold from './IdeaDraftHold';
import TunePlayer from './TunePlayer';
import { KINDS, ideaPicture, mediaRef, waitingText } from './ideaRows';

/** The lightbox item: the sketch's file at once, then its gallery record with the exact prompt. */
function useMediaItem({ media_key: key, title, premise }) {
  const base = useMemo(() => {
    const { type, ref } = mediaRef(key);
    if (type === 'image') return { ...normalizeImage({ filename: ref, prompt: premise }), label: title };
    const { src, video } = ideaPicture({ media_key: key });
    return { kind: 'video', key, id: ref, filename: `${ref}.mp4`, previewUrl: src, downloadUrl: video, prompt: premise || '(no prompt)', label: title };
  }, [key, title, premise]);
  const [found, setFound] = useState(null);
  useEffect(() => {
    let current = true;
    const { type, ref } = mediaRef(key);
    // Without a record the card's own words stand in for the prompt.
    fetchMediaRecord(type, ref).then((record) => { if (current && record) setFound({ key, record }); }, () => {});
    return () => { current = false; };
  }, [key]);
  return found?.key === key ? { ...mergeMediaRecord(base, found.record), label: title } : base;
}

function Picture({ sketch, nav, onClose, onKeyDown, reaction, details }) {
  const item = useMediaItem(sketch);
  return (
    <MediaLightbox
      item={item}
      onClose={onClose}
      {...nav}
      paneTitle="Idea"
      pageActions={(
        <div role="presentation" onKeyDown={onKeyDown} className="space-y-3 border-b border-port-border pb-3">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-port-text">{sketch.title}</h2>
            {sketch.premise && sketch.premise !== item.prompt && <p className="text-sm text-port-text-muted">{sketch.premise}</p>}
          </div>
          {reaction}
          {details}
        </div>
      )}
    />
  );
}

const ICON_BUTTON = 'inline-flex h-11 w-11 items-center justify-center rounded-full text-port-text-muted hover:bg-port-border/50 hover:text-port-text disabled:opacity-30';

function Reader({ sketch, nav, onKeyDown, onClose, footer, children }) {
  const closeRef = useRef(null);
  return (
    <Modal open onClose={onClose} size="lg" ariaLabel={sketch?.title || 'Idea'} initialFocusRef={closeRef} panelClassName="flex flex-col overflow-hidden rounded-xl border border-port-border bg-port-card">
      <div
        role="presentation"
        className="flex min-h-0 flex-col"
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (shouldIgnoreGlobalKey(event, { enabledInDialog: true })) return;
          if (event.key === 'ArrowLeft' && nav.hasPrevious) nav.onPrevious();
          if (event.key === 'ArrowRight' && nav.hasNext) nav.onNext();
        }}
      >
        <header className="flex shrink-0 items-center gap-1 px-3 py-2">
          <p className="min-w-0 flex-1 truncate pl-2 text-xs uppercase tracking-wide text-port-text-muted">
            {sketch && KINDS[sketch.kind]}{sketch?.version > 1 && ` · v${sketch.version}`}
          </p>
          <button type="button" disabled={!nav.hasPrevious} onClick={nav.onPrevious} aria-label="Previous idea" className={ICON_BUTTON}><ChevronLeft className="h-5 w-5" /></button>
          <button type="button" disabled={!nav.hasNext} onClick={nav.onNext} aria-label="Next idea" className={ICON_BUTTON}><ChevronRight className="h-5 w-5" /></button>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Close" className={ICON_BUTTON}><X className="h-5 w-5" /></button>
        </header>
        <div className="min-h-0 space-y-4 overflow-y-auto px-5 pb-6">{children}</div>
        {footer && <div className="shrink-0 border-t border-port-border px-3 py-2">{footer}</div>}
      </div>
    </Modal>
  );
}

function Words({ sketch }) {
  const waiting = waitingText(sketch);
  if (waiting) {
    return (
      <>
        {sketch.premise && <p className="text-port-text-muted">{sketch.premise}</p>}
        <p role="status" className="text-port-text-muted">{waiting}.</p>
        {sketch.status === 'queued' && sketch.idea_id && <IdeaDraftHold />}
      </>
    );
  }
  if (sketch.kind === 'synth') {
    if (!sketch.audio_filename) return <p className="text-port-text-muted">The sound of this tune is gone.</p>;
    const { ref } = mediaRef(sketch.media_key);
    return (
      <div className="space-y-2">
        {sketch.premise && <p className="text-port-text-muted">{sketch.premise}</p>}
        <TunePlayer key={sketch.id} src={trackAudioUrl(sketch.audio_filename)} title={sketch.title} />
        <Link to={`/music/daw/track/${encodeURIComponent(ref)}`} className="inline-flex min-h-11 items-center text-sm text-port-accent hover:underline">Open in Music</Link>
      </div>
    );
  }
  return (
    <>
      {sketch.premise && <p className="text-port-text-muted">{sketch.premise}</p>}
      <div className="idea-reading"><MarkdownOutput content={sketch.output || sketch.excerpt || ''} preserveLineBreaks allowImages={false} /></div>
    </>
  );
}

/** `sketch` is null while a linked idea loads; `error` says why it cannot be shown. `nav` steps through the cards as they lie on the page. */
export default function OpenIdea({ sketch, error, nav, onClose, onKeyDown, onReact, ...actions }) {
  if (!sketch) {
    return (
      <Reader sketch={null} nav={nav} onClose={onClose}>
        {error
          ? <p role="alert">{error.status === 404 ? 'This idea is no longer here.' : `This idea could not be opened. ${error.message || ''}`}</p>
          : <p role="status" className="text-port-text-muted">Loading…</p>}
      </Reader>
    );
  }
  const reaction = <IdeaReaction sketch={sketch} onReact={onReact} />;
  const details = <IdeaDetails sketch={sketch} {...actions} />;
  if (ideaPicture(sketch)) return <Picture sketch={sketch} nav={nav} onClose={onClose} onKeyDown={onKeyDown} reaction={reaction} details={details} />;
  return (
    <Reader sketch={sketch} nav={nav} onClose={onClose} onKeyDown={onKeyDown} footer={!waitingText(sketch) && reaction}>
      <h2 className="text-2xl font-semibold leading-tight text-port-text [overflow-wrap:anywhere]">{sketch.title}</h2>
      <Words sketch={sketch} />
      <div className="border-t border-port-border pt-4">{details}</div>
    </Reader>
  );
}
