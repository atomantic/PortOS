import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { GitBranch, LayoutGrid, Save, Sparkles } from '../icons';
import { EXPLORE_KINDS, EXPLORE_KIND_IDS, EXPLORE_ROUND_DEFAULT, EXPLORE_TEXT_MAX, exploreTreeIndex } from '../../../../server/lib/conceptExplorer/conceptExplorer.js';
import { getExploreTree, previewExploreRound } from '../../services/apiExplorer';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import ModelInputPreview from '../media/ModelInputPreview';
import SentPromptPanel from '../media/SentPromptPanel';
import MediaImage from '../MediaImage';
import ListLoadError from '../ui/ListLoadError';
import PageSkeleton from '../ui/PageSkeleton';
import useExploreRound from './useExploreRound';
import ExplorerSaveForm from './ExplorerSaveForm';
import {
  ExplorerMasonry, ExplorerPendingTiles, ExplorerTile, exploreButtonClass, exploreFieldClass, explorePath, explorePrimaryClass, imageSrc,
} from './ExplorerParts';

const LOADING = Object.freeze({ state: 'loading', nodes: [], error: null, truncated: false });

function Thumb({ node, current, label }) {
  return (
    <Link to={explorePath(node.filename)} aria-label={label} aria-current={current ? 'true' : undefined}
      className="shrink-0 rounded border-2 border-transparent aria-[current=true]:border-port-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11">
      <MediaImage thumbnail src={imageSrc(node.filename)} alt={label} loading="lazy" className="h-14 w-14 rounded object-cover" />
    </Link>
  );
}

// One picked image: the path that led to it, its sibling options (another
// path), the options that branch from it, and the next round.
export default function ExplorerFocus({ filename, kind, options }) {
  const id = useId();
  const [tree, setTree] = useState(LOADING);
  const [attempt, setAttempt] = useState(0);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  // An image never explored before has no kind yet: the user says what it is.
  const [pickedKind, setPickedKind] = useState(kind);
  const round = useExploreRound(filename);

  useEffect(() => {
    let live = true;
    setTree(LOADING);
    getExploreTree(filename, { silent: true })
      .then((result) => { if (live) setTree({ state: 'ready', nodes: result.nodes, error: null, truncated: result.truncated }); })
      .catch((error) => { if (live) setTree({ ...LOADING, state: 'error', error }); });
    return () => { live = false; };
  }, [filename, attempt]);

  const { path, children, byName } = useMemo(() => exploreTreeIndex(tree.nodes, filename), [tree.nodes, filename]);
  const node = byName.get(filename) || null;
  const deeper = children.get(filename) || [];
  const siblings = node?.parent ? children.get(node.parent) || [] : [];
  const focusKind = node?.kind || pickedKind;
  const render = { imageMode: options.imageMode, imageModelId: options.imageModelId, referenceImageFiles: [] };
  const steer = note.trim();
  const subject = { kind: focusKind, parent: filename, ...(steer ? { note: steer } : {}) };
  const preview = useModelInputPreview(previewExploreRound, { ...subject, ...render }, { enabled: !!node });
  const busy = !!round.busy;

  const more = async (event) => {
    event.preventDefault();
    if (busy) return;
    if (await round.start(subject, render, { vary: options.vary })) setNote('');
  };
  const { drop } = round;
  // The landed option joins the tree at once; the server records the same lineage.
  const landed = useCallback((option, landedFilename) => {
    setTree((prev) => (prev.nodes.some((n) => n.filename === landedFilename) ? prev
      : { ...prev, nodes: [...prev.nodes, { filename: landedFilename, parent: filename, kind: focusKind, idea: node?.idea || null, variation: option.variation || null }] }));
    drop(option.jobId);
  }, [drop, filename, focusKind, node?.idea]);

  if (tree.state === 'loading') return <PageSkeleton header="none" label="Loading exploration" cards={3} sidebar={false} />;
  if (tree.state === 'error') {
    return (
      <div className="space-y-3">
        <ListLoadError what="this exploration" error={tree.error} onRetry={() => setAttempt((n) => n + 1)} />
        <Link to="/explorer" className={exploreButtonClass}><LayoutGrid size={14} aria-hidden="true" /> Back to the board</Link>
      </div>
    );
  }

  const caption = node.variation || node.idea || '';
  return (
    <div className="space-y-4">
      <nav aria-label="Path to this option" className="flex items-center gap-2 overflow-x-auto pb-1">
        <Link to="/explorer" className={`${exploreButtonClass} shrink-0`}><LayoutGrid size={14} aria-hidden="true" /> Board</Link>
        {path.map((step, index) => <Thumb key={step.filename} node={step} current={step.filename === filename} label={index === 0 ? 'Starting point' : `Step ${index}`} />)}
      </nav>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] md:items-start">
        <figure className="min-w-0 overflow-hidden rounded-lg border border-port-border bg-port-card">
          <MediaImage src={imageSrc(filename)} alt={caption || 'Picked option'} className="max-h-[42vh] w-full object-contain md:max-h-[60vh]" />
          {caption && <figcaption className="p-2 text-xs leading-snug text-gray-300 whitespace-pre-wrap">{caption}</figcaption>}
        </figure>
        <div className="min-w-0 space-y-3">
          <form onSubmit={more} className="space-y-3 rounded-lg border border-port-border bg-port-card p-3">
            {!node.kind && (
              <div>
                <label htmlFor={`${id}-kind`} className="mb-1 block text-xs text-gray-400">This image is</label>
                <select id={`${id}-kind`} value={pickedKind} disabled={busy} onChange={(e) => setPickedKind(e.target.value)} className={exploreFieldClass}>
                  {EXPLORE_KIND_IDS.map((key) => <option key={key} value={key}>{EXPLORE_KINDS[key].label}</option>)}
                </select>
              </div>
            )}
            <div>
              <label htmlFor={`${id}-note`} className="mb-1 block text-xs text-gray-400">Steer the next options (optional)</label>
              <textarea id={`${id}-note`} rows={2} value={note} maxLength={EXPLORE_TEXT_MAX} disabled={busy}
                onChange={(e) => setNote(e.target.value)} placeholder={options.vary ? 'Leave blank and the model chooses the variations' : 'Older, warmer light, keep the coat'} className={exploreFieldClass} />
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={busy || !!preview.error} className={explorePrimaryClass}>
                <Sparkles size={14} aria-hidden="true" /> {round.busy || (steer ? `${EXPLORE_ROUND_DEFAULT} more, steered` : `${EXPLORE_ROUND_DEFAULT} more like this`)}
              </button>
              {!saving && <button type="button" onClick={() => setSaving(true)} className={exploreButtonClass}>
                <Save size={14} aria-hidden="true" /> Save to catalog</button>}
            </div>
            <ModelInputPreview preview={preview} prompt={steer} referencesIntro="The picked image is sent with the prompt as the image to vary." />
            {round.written && <SentPromptPanel {...round.written} />}
            {round.notice && <p role="status" className="text-sm text-port-warning">{round.notice}</p>}
            {round.error && <p role="alert" className="text-sm text-port-error">{round.error}</p>}
          </form>
          {saving && <ExplorerSaveForm node={node} kind={focusKind} onCancel={() => setSaving(false)} />}
        </div>
      </div>

      {siblings.length > 1 && (
        <section aria-label="Other options from the same round" className="space-y-1">
          <h2 className="text-xs uppercase tracking-wider text-gray-500">Take another path</h2>
          <div className="flex gap-2 overflow-x-auto pb-1">
            {siblings.map((sibling) => <Thumb key={sibling.filename} node={sibling} current={sibling.filename === filename} label={sibling.variation || 'Sibling option'} />)}
          </div>
        </section>
      )}

      <section aria-label="Options from this image" className="space-y-2">
        <h2 className="flex items-center gap-1.5 text-xs uppercase tracking-wider text-gray-500">
          <GitBranch size={12} aria-hidden="true" /> Deeper from here
        </h2>
        {!deeper.length && !round.pending.length && <p className="text-sm text-gray-400">Nothing branches from this image yet.</p>}
        {(deeper.length > 0 || round.pending.length > 0) && (
          <ExplorerMasonry label="Options from this image">
            {deeper.map((child) => <ExplorerTile key={child.filename} node={child} badge={(children.get(child.filename) || []).length} />)}
            <ExplorerPendingTiles pending={round.pending} onLanded={landed} onFailed={round.fail} />
          </ExplorerMasonry>
        )}
        {tree.truncated && <p role="status" className="text-xs text-port-warning">This tree is larger than the Explorer shows at once. Open a deeper option to see its branch.</p>}
      </section>
    </div>
  );
}
