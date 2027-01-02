/** The ideas of one run in a commission's history, to look at and react to. */
import { useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import useAsyncAction from '../../hooks/useAsyncAction';
import { videoPosterForJob, videoSrcForJob } from '../../lib/creativeDirectorPreview.js';
import { getSketch, listSketches } from '../../services/apiCreativeSketches.js';
import { trackAudioUrl } from '../../services/apiTracks.js';
import MediaImage from '../MediaImage';
import MediaPreview from '../media/MediaPreview';
import { normalizeImage } from '../media/normalize';
import SentPromptPanel from '../media/SentPromptPanel';
import CollapsibleText from '../ui/CollapsibleText';
import CodePrompts from '../ideas/CodePrompts.jsx';
import { canTryAgain, mediaRef, sketchReaction } from '../ideas/ideaRows';
import { RunFeedback } from './RunFeedback.jsx';
import SketchSeed from './SketchSeed.jsx';
import useSwapFocus from '../../hooks/useSwapFocus.js';

const KIND_LABEL = { image: 'Image', clip: 'Clip', synth: 'Synth tune', text: 'Text' };
const WAITING = { queued: 'Waiting to render…', running: 'Making it…' };

function SketchMedia({ sketch, onOpen }) {
  const { type, ref } = mediaRef(sketch.media_key);
  const textId = useId();
  if (sketch.kind === 'text') {
    return sketch.excerpt ? <div className="px-3 pt-3"><CollapsibleText id={textId} text={sketch.excerpt} lines={6} className="text-sm text-port-text" /></div> : null;
  }
  if (type === 'image') {
    return (
      <button type="button" onClick={() => onOpen(ref, sketch)} aria-label={`Open ${sketch.title}`} className="block w-full min-h-[44px] min-w-[44px]">
        <MediaImage thumbnail loading="lazy" src={`/data/images/${encodeURIComponent(ref)}`} alt={sketch.premise || sketch.title} className="block h-auto w-full" />
      </button>
    );
  }
  if (type === 'video') {
    return <video controls playsInline preload="none" poster={videoPosterForJob(ref)} src={videoSrcForJob(ref)} aria-label={sketch.title} className="block h-auto w-full" />;
  }
  if (type === 'track') {
    return (
      <div className="flex flex-col items-start gap-2 px-3 pt-3">
        {sketch.audio_filename && <audio controls preload="none" src={trackAudioUrl(sketch.audio_filename)} aria-label={sketch.title} className="w-full" />}
        <Link to={`/music/daw/track/${encodeURIComponent(ref)}`} className="text-xs text-port-accent hover:underline pointer-coarse:min-h-11">Open in Music</Link>
      </div>
    );
  }
  return (
    <p className={`flex aspect-video items-center justify-center bg-port-bg px-4 text-center text-xs ${sketch.status === 'failed' ? 'text-port-error' : 'text-port-text-muted'}`}>
      {WAITING[sketch.status] || sketch.failure_reason || 'Nothing was made.'}
    </p>
  );
}

function SentPrompt({ id }) {
  const [sketch, setSketch] = useState(null);
  const [load, loading] = useAsyncAction(async () => setSketch(await getSketch(id, { silent: true })), { errorMessage: 'The prompt could not be loaded' });
  if (sketch) return (
    <>
      <SentPromptPanel sentPrompt={sketch.sent_prompt} additions={sketch.request?.promptAdditions} alwaysShowFull />
      <CodePrompts prompts={sketch.request?.codePrompts} />
    </>
  );
  return <button type="button" disabled={loading} onClick={load} className="self-start text-port-accent hover:underline pointer-coarse:min-h-11">Show what was sent</button>;
}

/** The way from a run to its idea; nothing while it is still being made. */
export function SketchLink({ sketch }) {
  const retry = canTryAgain(sketch);
  if (!retry && WAITING[sketch.status]) return null;
  return (
    <Link to={`/creative-commission?sketch=${encodeURIComponent(sketch.id)}`} aria-label={retry ? `Open to try again: ${sketch.title}` : undefined}
      className="self-start text-port-accent hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center">{retry ? 'Open to try again' : 'Open sketch'}</Link>
  );
}

function SketchTile({ sketch, onOpen, onRate }) {
  return (
    <li className="flex min-w-0 flex-col overflow-hidden rounded border border-port-border bg-port-card">
      <SketchMedia sketch={sketch} onOpen={onOpen} />
      <div className="flex flex-1 flex-col gap-1.5 p-3 text-xs">
        <p className="text-port-text-muted">{KIND_LABEL[sketch.kind]}</p>
        <h4 className="text-sm font-medium text-port-text">{sketch.title}</h4>
        {sketch.premise && <p className="text-port-text-muted">{sketch.premise}</p>}
        <SketchSeed sketch={sketch} />
        <SentPrompt id={sketch.id} />
        <SketchLink sketch={sketch} />
        {sketch.status !== 'failed' && !WAITING[sketch.status] && (
          <div className="mt-auto pt-1">
            <RunFeedback sketch runId={sketch.id} name={sketch.title} onRate={onRate} current={sketchReaction(sketch)} />
          </div>
        )}
      </div>
    </li>
  );
}

/** `sketches` lacks some or all of a run that is older than the page's list, which loads the rest on request. */
export default function SketchSetRun({ run, sketches, onRateSketch, onSketchesLoaded }) {
  const [preview, setPreview] = useState(null);
  const [asked, setAsked] = useState(false);
  const missing = !asked && !!run.sketchIds && !run.sketchIds.every((id) => sketches?.some((sketch) => sketch.id === id));
  const sketchesRef = useSwapFocus(!missing);
  const [load, loading] = useAsyncAction(
    async () => {
      onSketchesLoaded(await listSketches({ source: 'commission', runId: run.id, status: 'queued,running,ready,failed,kept,parked,superseded,deleted', limit: 100 }, { silent: true }));
      setAsked(true);
    },
    { errorMessage: 'The sketches could not be loaded' },
  );
  const showAll = missing && <button ref={sketchesRef} type="button" disabled={loading} onClick={load} className="port-btn port-btn-secondary self-start">Show {sketches && 'all '}{run.sketchIds.length} sketches</button>;
  if (!sketches) return showAll;
  // The set's own order, not the order the renders finished in. A finished project's pictures were saved together, in order.
  const byId = new Map(sketches.map((sketch) => [sketch.id, sketch]));
  const ordered = (run.sketchIds ? run.sketchIds.map((id) => byId.get(id)).filter(Boolean) : sketches).filter(sketch => sketch.status !== 'deleted');
  const images = ordered.map((sketch) => [sketch, mediaRef(sketch.media_key)]).filter(([, { type }]) => type === 'image')
    .map(([sketch, { ref }]) => normalizeImage({ filename: ref, prompt: sketch.premise }));
  return (
    <>
      {run.status === 'completed' && run.reason && <p className="text-xs text-port-warning">{run.reason}</p>}
      <ul ref={missing ? null : sketchesRef} aria-label="Sketches" className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {ordered.map((sketch) => (
          <SketchTile key={sketch.id} sketch={sketch} onRate={onRateSketch} onOpen={(filename) => setPreview(images.find((item) => item.filename === filename))} />
        ))}
      </ul>
      {showAll}
      <MediaPreview preview={preview} setPreview={setPreview} items={images} />
    </>
  );
}
