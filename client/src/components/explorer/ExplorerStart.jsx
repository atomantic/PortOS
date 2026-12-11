import { useCallback, useId, useState } from 'react';
import { ImagePlus, Images, Sparkles, X } from '../icons';
import { useNavigate } from '../../lib/router/index.js';
import { exploreHref } from './ExploreLink';
import { EXPLORE_KINDS, EXPLORE_MAX_REFERENCES, EXPLORE_ROUND_DEFAULT, EXPLORE_TEXT_MAX } from '../../../../server/lib/conceptExplorer/conceptExplorer.js';
import { listExploreBoard, previewExploreRound } from '../../services/apiExplorer';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import useListResource from '../../hooks/useListResource';
import GalleryImagePicker from '../imageGen/GalleryImagePicker';
import ModelInputPreview from '../media/ModelInputPreview';
import SentPromptPanel from '../media/SentPromptPanel';
import MediaImage from '../MediaImage';
import ListLoadError from '../ui/ListLoadError';
import useExploreRound from './useExploreRound';
import {
  ExplorerMasonry, ExplorerPendingTiles, ExplorerTile, exploreAspect, exploreBarClass, exploreBarFieldClass, exploreIconClass, exploreSendClass, imageSrc,
} from './ExplorerParts';

const PLACEHOLDER = {
  character: 'Describe a character…',
  place: 'Describe a place…',
  object: 'Describe an object…',
};
const fetchBoard = () => listExploreBoard({}, { silent: true }).then((page) => page.items);

// The board: start a new idea, and every starting point explored so far.
export default function ExplorerStart({ kind, options }) {
  const id = useId();
  const [prompt, setPrompt] = useState('');
  const [references, setReferences] = useState([]);
  // Which gallery pick is open: 'reference' guides a new idea, 'target' explores the picked image itself.
  const [picking, setPicking] = useState(null);
  const navigate = useNavigate();
  const board = useListResource(fetchBoard);
  const round = useExploreRound('board');
  const render = { referenceImageFiles: references, imageMode: options.imageMode, imageModelId: options.imageModelId };
  const idea = prompt.trim();
  const preview = useModelInputPreview(previewExploreRound, { kind, prompt: idea, ...render }, { enabled: !!idea });
  const busy = !!round.busy;

  const explore = async (event) => {
    event.preventDefault();
    if (!idea || busy) return;
    await round.start({ kind, prompt: idea }, render, { vary: options.vary, aspect: exploreAspect(kind) });
  };
  const { setItems } = board;
  const { drop } = round;
  // The landed option joins the board at once; the server records the same lineage.
  const landed = useCallback((option, filename) => {
    setItems((prev) => (prev.some((n) => n.filename === filename) ? prev
      : [{ filename, parent: null, kind, idea, variation: option.variation || null, children: 0 }, ...prev]));
    drop(option.jobId);
  }, [setItems, drop, kind, idea]);

  return (
    <div className="space-y-4">
      <form onSubmit={explore} className="mx-auto max-w-2xl space-y-2">
        <div className={exploreBarClass}>
          {references.length < EXPLORE_MAX_REFERENCES && (
            <button type="button" aria-label="Add reference image" title="Add reference image" onClick={() => setPicking('reference')} disabled={busy} className={exploreIconClass}>
              <ImagePlus size={18} aria-hidden="true" />
            </button>
          )}
          <textarea id={`${id}-prompt`} aria-label="Idea" rows={1} value={prompt} maxLength={EXPLORE_TEXT_MAX} disabled={busy}
            onChange={(e) => setPrompt(e.target.value)} placeholder={PLACEHOLDER[kind]} className={`${exploreBarFieldClass} field-sizing-content max-h-40`} />
          <button type="submit" disabled={!idea || busy || !!preview.error} data-pending={busy || undefined}
            aria-label={`Explore ${EXPLORE_ROUND_DEFAULT} ${EXPLORE_KINDS[kind].label.toLowerCase()} options`} title={round.busy || `Explore ${EXPLORE_ROUND_DEFAULT} options`} className={exploreSendClass}>
            <Sparkles size={18} aria-hidden="true" />
          </button>
        </div>
        {references.length > 0 && (
          <div className="flex flex-wrap gap-3 px-2 pt-1">
            {references.map((filename) => (
              <span key={filename} className="relative">
                <MediaImage thumbnail src={imageSrc(filename)} alt="Reference image" className="h-14 w-14 rounded-xl object-cover" />
                <button type="button" aria-label="Remove reference image" onClick={() => setReferences((prev) => prev.filter((f) => f !== filename))}
                  className="port-media-overlay absolute -right-2 -top-2 flex h-7 w-7 items-center justify-center rounded-full pointer-coarse:h-11 pointer-coarse:w-11">
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        )}
        {idea && <ModelInputPreview preview={preview} prompt={idea} referencesIntro="Your reference images are sent with the prompt for look and feel." />}
        {round.written && <SentPromptPanel {...round.written} />}
        {round.notice && <p role="status" className="text-sm text-port-warning">{round.notice}</p>}
        {round.error && <p role="alert" className="text-sm text-port-error">{round.error}</p>}
      </form>
      <GalleryImagePicker open={!!picking} allowUpload onClose={() => setPicking(null)}
        onSelect={(item) => {
          if (!item?.filename) return;
          if (picking === 'target') navigate(exploreHref(item.filename, kind));
          else setReferences((prev) => (prev.includes(item.filename) ? prev : [...prev, item.filename].slice(0, EXPLORE_MAX_REFERENCES)));
        }} />

      {board.state === 'error' && <ListLoadError what="explorations" error={board.error} onRetry={board.retry} />}
      {board.state !== 'error' && (
        <ExplorerMasonry label="Explorations">
          <li>
            <button type="button" onClick={() => setPicking('target')} title="Explore an existing image"
              className="flex aspect-square w-full flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-port-border text-xs text-gray-400 hover:border-port-accent hover:text-port-accent">
              <Images size={22} aria-hidden="true" /> From history
            </button>
          </li>
          <ExplorerPendingTiles pending={round.pending} onLanded={landed} onFailed={round.fail} />
          {board.items.map((node) => <ExplorerTile key={node.filename} node={node} badge={node.children} />)}
        </ExplorerMasonry>
      )}
    </div>
  );
}
