/** What the user can do with an open idea, and where it came from. */
import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { formatDateTime } from '../../lib/formatters';
import { threadRefUrl } from '../../lib/threadRefKinds';
import { RunFeedback } from '../creative-commission/RunFeedback.jsx';
import SketchSeed from '../creative-commission/SketchSeed.jsx';
import SentPromptPanel from '../media/SentPromptPanel';
import DevelopAsMenu from '../threads/DevelopAsMenu';
import DevelopedAsLinks from '../threads/DevelopedAsLinks';
import { Archive, Bookmark, Lightbulb, RotateCcw } from '../icons';
import { developIdea } from '../../services/apiBrainThreads.js';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { SOURCES, canTryAgain, developTargets, ideaPicture, sketchReaction, statusBeforePark, waitingText } from './ideaRows';

const REVISION_LIMIT = 3000;

function sourceLink({ source, source_id: sourceId, source_name: name, idea_id: ideaId }) {
  if (source === 'commission') return name ? { to: `/creative-commission/${encodeURIComponent(sourceId)}`, label: name } : { label: 'A deleted commission' };
  if (source === 'mind') return { to: '/cos/mind', label: SOURCES.mind };
  return { to: threadRefUrl('brain.idea', ideaId), label: 'Your Brain idea' };
}

function Revision({ onRevise }) {
  const [text, setText] = useState('');
  return (
    <details>
      <summary className="cursor-pointer py-2 text-sm text-port-accent">Ask for a new version</summary>
      <label htmlFor="idea-revision" className="sr-only">What should change</label>
      <LimitedTextarea id="idea-revision" rows={3} limit={REVISION_LIMIT} value={text} onChange={(event) => setText(event.target.value)} placeholder="What should change?"
        className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text" />
      <button type="button" disabled={!text.trim() || isTextOverLimit(text, REVISION_LIMIT)} onClick={() => onRevise(text)} className="port-btn port-btn-secondary mt-2 min-h-11">Queue for tonight</button>
    </details>
  );
}

function SaveCommissionSketch({ id }) {
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(null);
  const save = async () => {
    if (busy) return;
    setBusy(true);
    const result = await developIdea({ kind: 'creative.sketch', id }, 'catalog-idea').catch(() => null);
    setBusy(false);
    if (result?.target?.openPath) setSaved(result);
  };
  return saved
    ? <div className="space-y-1">
      <Link to={saved.target.openPath} className="port-btn port-btn-secondary min-h-11">Open in Creative Catalog</Link>
      {saved.legacyCatalogLink && <p className="text-xs text-port-text-muted">This sketch was linked to an existing Catalog idea. Its contents and tags were left unchanged.</p>}
    </div>
    : <button type="button" disabled={busy} onClick={save} className="port-btn port-btn-secondary min-h-11 gap-1.5">
      <Lightbulb className="h-4 w-4" aria-hidden="true" /> {busy ? 'Saving to Creative Catalog…' : 'Save to Creative Catalog'}
    </button>;
}

/** Like, dislike and a note; nothing for a draft that has no text yet. */
export function IdeaReaction({ sketch, onReact }) {
  if (waitingText(sketch)) return null;
  return (
    <RunFeedback key={sketch.id} sketch runId={sketch.id} name={sketch.title} current={sketchReaction(sketch)}
      onRate={(_id, value, note) => onReact(sketch, { rating: value && (value === 'up' ? 'good' : 'bad'), note })} />
  );
}

export default function IdeaDetails({ sketch, onToggleKeep, onRestore, onPark, onRetry, onRevise, onOpen }) {
  const { id, status } = sketch;
  const from = sourceLink(sketch);
  const kept = status === 'kept';
  const commission = sketch.source === 'commission';
  const targets = developTargets(sketch).filter(target => !commission || target !== 'catalog-idea');
  const revisable = !!sketch.idea_id && sketch.revisable !== false && ['ready', 'failed'].includes(status);
  return (
    <div className="space-y-3 text-sm text-port-text">
      <div tabIndex={-1} className="flex flex-wrap items-center gap-2 outline-hidden">
        {['ready', 'kept'].includes(status) && (
          <button type="button" aria-pressed={kept} onClick={() => onToggleKeep(sketch)} title={commission ? "Keep in commission history (K)" : "Keep (K)"} className={`port-btn min-h-11 gap-1.5 ${kept ? 'port-btn-tint' : 'port-btn-secondary'}`}>
            <Bookmark className={`h-4 w-4 ${kept ? 'fill-current' : ''}`} aria-hidden="true" /> {kept ? 'Kept' : 'Keep'}
          </button>
        )}
        {canTryAgain(sketch) && (
          <button
            type="button"
            // The button goes away with the press, so the row it stood in keeps the keyboard's place.
            onClick={({ currentTarget }) => { currentTarget.parentElement.focus(); onRetry(sketch); }}
            className="port-btn port-btn-secondary min-h-11 gap-1.5"
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" /> Try again
          </button>
        )}
        {['queued', 'ready', 'failed'].includes(status) && (
          <button type="button" onClick={() => onPark(sketch)} title={commission ? "Move to Parked in commission history" : "Take it off the page"} className="port-btn port-btn-secondary min-h-11 gap-1.5">
            <Archive className="h-4 w-4" aria-hidden="true" /> Park
          </button>
        )}
        {['parked', 'superseded'].includes(status) && statusBeforePark(sketch) && (
          <button type="button" onClick={() => onRestore(sketch)} className="port-btn port-btn-secondary min-h-11">{status === 'parked' ? 'Bring back' : 'Use this version'}</button>
        )}
        {commission && ['ready', 'kept'].includes(status) && <SaveCommissionSketch key={id} id={id} />}
        {['ready', 'kept'].includes(status) && <DevelopAsMenu source={{ kind: 'creative.sketch', id }} targets={targets} triggerClassName="port-btn port-btn-secondary min-h-11" showLabel />}
      </div>
      {commission && <p className="text-xs text-port-text-muted">Keep marks this sketch in your commission history. Park moves it out of the active feed into Parked history without deleting it. Neither adds a Catalog idea. Save to Creative Catalog files an AI-generated idea tagged with its commission source, or opens an existing Catalog link.</p>}
      {status === 'superseded' && <p className="text-port-text-muted">A newer version replaced this one. If you use this one, the newer one is parked, unless you kept it.</p>}
      {status === 'failed' && <p role="alert" className="text-port-error">{sketch.failure_reason || 'No text was saved.'}</p>}
      <div className="space-y-1 text-xs">
        {status === 'failed' && sketch.request?.attempts?.map(({ failedAt, failureReason }) => (
          <p key={failedAt} className="text-port-text-muted">Tried before, {formatDateTime(failedAt)}: {failureReason}</p>
        ))}
        <SketchSeed sketch={sketch} />
        <p className="text-port-text-muted">
          From {from.to ? <Link to={from.to} className="text-port-accent hover:underline">{from.label}</Link> : from.label}, {formatDateTime(sketch.updated_at)}
        </p>
        {sketch.idea_id ? <DevelopedAsLinks kind="brain.idea" id={sketch.idea_id} /> : <DevelopedAsLinks kind="creative.sketch" id={id} />}
        {sketch.parent_id && <button type="button" onClick={() => onOpen(sketch.parent_id)} className="text-port-accent hover:underline pointer-coarse:min-h-11">Previous version</button>}
      </div>
      {revisable && <Revision key={`revise-${id}`} onRevise={(feedback) => onRevise(sketch, feedback)} />}
      {sketch.sent_prompt && (
        <details className="text-xs">
          <summary className="cursor-pointer py-2 text-sm text-port-accent">{ideaPicture(sketch) ? 'Exact prompt behind the idea' : 'Exact prompt'}</summary>
          <SentPromptPanel sentPrompt={sketch.sent_prompt} additions={sketch.request?.promptAdditions} alwaysShowFull initiallyExpanded />
        </details>
      )}
    </div>
  );
}
