import { useCallback, useId, useState } from 'react';
import { ImagePlus, Sparkles, X } from '../icons';
import { EXPLORE_KINDS, EXPLORE_MAX_REFERENCES, EXPLORE_ROUND_DEFAULT, EXPLORE_TEXT_MAX } from '../../../../server/lib/conceptExplorer/conceptExplorer.js';
import { listExploreBoard, previewExploreRound } from '../../services/apiExplorer';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import useListResource from '../../hooks/useListResource';
import GalleryImagePicker from '../imageGen/GalleryImagePicker';
import ModelInputPreview from '../media/ModelInputPreview';
import SentPromptPanel from '../media/SentPromptPanel';
import MediaImage from '../MediaImage';
import EmptyState from '../EmptyState';
import ListLoadError from '../ui/ListLoadError';
import useExploreRound from './useExploreRound';
import {
  ExplorerMasonry, ExplorerPendingTiles, ExplorerTile, exploreButtonClass, exploreFieldClass, explorePrimaryClass, imageSrc,
} from './ExplorerParts';

const PLACEHOLDER = {
  character: 'Who is this? Age, build, face, hair, clothing, mood.',
  place: 'Where is this? Space, era, light, weather, mood.',
  object: 'What is this? Shape, materials, wear, scale.',
};
const fetchBoard = () => listExploreBoard({}, { silent: true }).then((page) => page.items);

// The board: start a new idea, and every starting point explored so far.
export default function ExplorerStart({ kind, options }) {
  const id = useId();
  const [prompt, setPrompt] = useState('');
  const [references, setReferences] = useState([]);
  const [picking, setPicking] = useState(false);
  const board = useListResource(fetchBoard);
  const round = useExploreRound('board');
  const render = { referenceImageFiles: references, imageMode: options.imageMode, imageModelId: options.imageModelId };
  const idea = prompt.trim();
  const preview = useModelInputPreview(previewExploreRound, { kind, prompt: idea, ...render }, { enabled: !!idea });
  const busy = !!round.busy;

  const explore = async (event) => {
    event.preventDefault();
    if (!idea || busy) return;
    await round.start({ kind, prompt: idea }, render, { vary: options.vary });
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
    <div className="space-y-5">
      <form onSubmit={explore} className="space-y-3 rounded-lg border border-port-border bg-port-card p-3">
        <div>
          <label htmlFor={`${id}-prompt`} className="mb-1 block text-xs text-gray-400">Idea</label>
          <textarea id={`${id}-prompt`} rows={3} value={prompt} maxLength={EXPLORE_TEXT_MAX} disabled={busy}
            onChange={(e) => setPrompt(e.target.value)} placeholder={PLACEHOLDER[kind]} className={exploreFieldClass} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {references.map((filename) => (
            <span key={filename} className="relative">
              <MediaImage thumbnail src={imageSrc(filename)} alt="Reference image" className="h-16 w-16 rounded border border-port-border object-cover" />
              <button type="button" aria-label="Remove reference image" onClick={() => setReferences((prev) => prev.filter((f) => f !== filename))}
                className="port-media-overlay absolute -right-2 -top-2 flex h-7 w-7 items-center justify-center rounded-full pointer-coarse:h-11 pointer-coarse:w-11">
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          ))}
          {references.length < EXPLORE_MAX_REFERENCES && (
            <button type="button" onClick={() => setPicking(true)} disabled={busy} className={exploreButtonClass}>
              <ImagePlus size={14} aria-hidden="true" /> Add reference image
            </button>
          )}
        </div>
        <button type="submit" disabled={!idea || busy || !!preview.error} className={explorePrimaryClass}>
          <Sparkles size={14} aria-hidden="true" /> {round.busy || `Explore ${EXPLORE_ROUND_DEFAULT} ${EXPLORE_KINDS[kind].label.toLowerCase()} options`}
        </button>
        {idea && <ModelInputPreview preview={preview} prompt={idea} referencesIntro="Your reference images are sent with the prompt for look and feel." />}
        {round.written && <SentPromptPanel {...round.written} />}
        {round.notice && <p role="status" className="text-sm text-port-warning">{round.notice}</p>}
        {round.error && <p role="alert" className="text-sm text-port-error">{round.error}</p>}
      </form>
      <GalleryImagePicker open={picking} allowUpload onClose={() => setPicking(false)}
        onSelect={(item) => { if (item?.filename) setReferences((prev) => (prev.includes(item.filename) ? prev : [...prev, item.filename].slice(0, EXPLORE_MAX_REFERENCES))); }} />

      {board.state === 'error' && <ListLoadError what="explorations" error={board.error} onRetry={board.retry} />}
      {board.state === 'ready' && !board.items.length && !round.pending.length && (
        <EmptyState icon={Sparkles} title="Nothing explored yet" message="Describe an idea above, or open any image in Media History and choose Explore." />
      )}
      {(board.items.length > 0 || round.pending.length > 0) && (
        <ExplorerMasonry label="Explorations">
          <ExplorerPendingTiles pending={round.pending} onLanded={landed} onFailed={round.fail} />
          {board.items.map((node) => <ExplorerTile key={node.filename} node={node} badge={node.children} />)}
        </ExplorerMasonry>
      )}
    </div>
  );
}
