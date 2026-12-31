/** One idea on the wall: the picture, tune or text itself, with Like and Dislike in its corner. */
import { memo, useState } from 'react';
import MediaImage from '../MediaImage';
import { Bookmark, Play, ThumbsDown, ThumbsUp } from '../icons';
import { trackAudioUrl } from '../../services/apiTracks.js';
import TunePlayer from './TunePlayer';
import { KINDS, ideaPicture, ideaText, waitingText } from './ideaRows';

// The gallery thumbnail's short side is 512 px; a larger picture uses the 1920 px cover, so it stays sharp.
const THUMBNAIL_REACH = 576;

/** A hue of its own for every tune, so two on one wall look different. */
const hueOf = (id) => [...id].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 360, 7);

function Reaction({ value, icon: Icon, tone, sketch, onReact }) {
  const chosen = sketch.rating === value;
  const name = value === 'good' ? 'Like' : 'Dislike';
  return (
    <button
      type="button"
      onClick={() => onReact(sketch, { rating: chosen ? null : value })}
      aria-label={`${name} ${sketch.title}`}
      aria-pressed={chosen}
      title={`${name} (${value === 'good' ? 'L' : 'D'})`}
      className={`port-media-overlay-item idea-reaction h-9 w-9 pointer-coarse:h-11 pointer-coarse:w-11 ${chosen ? tone : ''} ${sketch.rating && !chosen ? 'idea-reaction-other' : ''}`}
    >
      <Icon className={`h-[1.125rem] w-[1.125rem] ${chosen ? 'fill-current' : ''}`} aria-hidden="true" />
    </button>
  );
}

function IdeaCard({ sketch, width, height, onOpen, onReact }) {
  const [missing, setMissing] = useState(false);
  const { id, title, kind, status } = sketch;
  const picture = missing ? null : ideaPicture(sketch);
  const waiting = waitingText(sketch);
  const words = ideaText(sketch);
  const isTune = kind === 'synth';
  const small = !width || Math.min(width, height) * window.devicePixelRatio <= THUMBNAIL_REACH;
  const open = () => onOpen(id);

  return (
    <li
      data-sketch={id}
      data-rated={sketch.rating || undefined}
      className={`idea-card group ${isTune ? 'idea-tune always-dark' : picture ? '' : 'idea-page'}`}
      style={{ width, height, '--idea-hue': isTune ? hueOf(id) : undefined }}
    >
      <button type="button" onClick={open} aria-label={`Open ${title}, ${KINDS[kind]?.toLowerCase()}`} aria-keyshortcuts={sketch.source === 'commission' ? 'L D' : 'L D K'} className="idea-open">
        {picture ? (
          <MediaImage
            key={picture.src}
            src={picture.src}
            fallbackVideoSrc={picture.video}
            thumbnail={small}
            cover={!small}
            alt=""
            loading="lazy"
            onError={() => setMissing(true)}
            className="h-full w-full object-cover"
          />
        ) : (
          <span className="idea-words">
            <span className="idea-title">{title}</span>
            {waiting ? <span className="text-sm text-port-text-muted">{waiting}</span> : !isTune && words && <span className="idea-text">{words}</span>}
          </span>
        )}
      </button>

      {picture?.video && (
        <span aria-hidden="true" className="port-media-overlay pointer-events-none absolute left-1/2 top-1/2 flex h-12 w-12 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full">
          <Play className="ml-0.5 h-5 w-5" />
        </span>
      )}
      {picture && <span aria-hidden="true" className="idea-caption port-media-overlay">{title}</span>}
      {isTune && sketch.audio_filename && <TunePlayer src={trackAudioUrl(sketch.audio_filename)} title={title} className="absolute bottom-3 left-3 right-28" />}
      {status === 'kept' && (
        <span role="img" aria-label="Kept" title="Kept" className="port-media-overlay pointer-events-none absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-full">
          <Bookmark className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
        </span>
      )}
      {!waiting && (
        <div className="port-media-overlay idea-reactions">
          <Reaction value="good" icon={ThumbsUp} tone="text-port-success" sketch={sketch} onReact={onReact} />
          <Reaction value="bad" icon={ThumbsDown} tone="text-port-error" sketch={sketch} onReact={onReact} />
        </div>
      )}
    </li>
  );
}

export default memo(IdeaCard);
