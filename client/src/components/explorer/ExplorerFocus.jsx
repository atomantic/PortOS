import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { LayoutGrid, Save, Sparkles } from '../icons';
import { EXPLORE_KINDS, EXPLORE_KIND_IDS, EXPLORE_ROUND_DEFAULT, EXPLORE_TEXT_MAX, exploreTreeIndex } from '../../../../server/lib/conceptExplorer/conceptExplorer.js';
import { getExploreTree, previewExploreRound } from '../../services/apiExplorer';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../../lib/safeStorage';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import ModelInputPreview from '../media/ModelInputPreview';
import SentPromptPanel from '../media/SentPromptPanel';
import MediaImage from '../MediaImage';
import ListLoadError from '../ui/ListLoadError';
import PageSkeleton from '../ui/PageSkeleton';
import useExploreRound from './useExploreRound';
import ExplorerSaveForm from './ExplorerSaveForm';
import ExplorerTreeMap from './ExplorerTreeMap';
import {
  ExplorerMasonry, ExplorerPendingTiles, ExplorerTile, exploreAspect, exploreBarClass, exploreBarFieldClass, exploreButtonClass, exploreFieldClass, exploreIconClass, explorePath, exploreSendClass, imageSrc,
} from './ExplorerParts';

const LOADING = Object.freeze({ state: 'loading', nodes: [], error: null, truncated: false });
const TREE_LARGE_KEY = 'portos.explorer.treeLarge';
// The tree last shown, so stepping to another image in it paints at once while the fresh read is in flight.
let lastTree = LOADING;
const startingTree = (filename) => (lastTree.nodes.some((n) => n.filename === filename) ? lastTree : LOADING);

function Thumb({ node, current, label }) {
  return (
    <Link to={explorePath(node.filename)} aria-label={label} aria-current={current ? 'true' : undefined}
      className="shrink-0 rounded-xl border-2 border-transparent opacity-70 hover:opacity-100 aria-[current=true]:border-port-accent aria-[current=true]:opacity-100">
      <MediaImage thumbnail src={imageSrc(node.filename)} alt={label} loading="lazy" className="h-12 w-12 rounded-[10px] object-cover" />
    </Link>
  );
}

// One picked image: the path that led to it, the whole tree as a map, the
// options that branch from it, and the next round.
export default function ExplorerFocus({ filename, kind, options }) {
  const id = useId();
  const [tree, setTree] = useState(() => startingTree(filename));
  const [treeLarge, setTreeLarge] = useState(() => safeReadJsonStorage(TREE_LARGE_KEY, false) === true);
  const toggleTreeLarge = () => setTreeLarge((large) => { safeWriteJsonStorage(TREE_LARGE_KEY, !large); return !large; });
  const [attempt, setAttempt] = useState(0);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  // An image never explored before has no kind yet: the user says what it is.
  const [pickedKind, setPickedKind] = useState(kind);
  const round = useExploreRound(filename);

  useEffect(() => {
    let live = true;
    setTree(startingTree(filename));
    getExploreTree(filename, { silent: true })
      .then((result) => { if (live) setTree({ state: 'ready', nodes: result.nodes, error: null, truncated: result.truncated }); })
      .catch((error) => { if (live) setTree({ ...LOADING, state: 'error', error }); });
    return () => { live = false; };
  }, [filename, attempt]);

  useEffect(() => { if (tree.state === 'ready') lastTree = tree; }, [tree]);
  const { path, children, byName } = useMemo(() => exploreTreeIndex(tree.nodes, filename), [tree.nodes, filename]);
  const node = byName.get(filename) || null;
  const deeper = children.get(filename) || [];
  const focusKind = node?.kind || pickedKind;
  const render = { imageMode: options.imageMode, imageModelId: options.imageModelId, referenceImageFiles: [] };
  const steer = note.trim();
  const subject = { kind: focusKind, parent: filename, ...(steer ? { note: steer } : {}) };
  const preview = useModelInputPreview(previewExploreRound, { ...subject, ...render }, { enabled: !!node });
  const busy = !!round.busy;

  const more = async (event) => {
    event.preventDefault();
    if (busy) return;
    if (await round.start(subject, render, { vary: options.vary, aspect: exploreAspect(focusKind, node) })) setNote('');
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
  const treeMap = tree.nodes.length > 1 && <ExplorerTreeMap nodes={tree.nodes} focus={filename} path={path} large={treeLarge} onToggleSize={toggleTreeLarge} />;
  const picked = (
    <MediaImage src={imageSrc(filename)} alt={caption || 'Picked option'} title={caption || undefined}
      className={`mx-auto max-w-full rounded-2xl object-contain ${treeLarge && treeMap ? 'max-h-[40vh]' : 'max-h-[46vh] md:max-h-[64vh]'}`} />
  );
  const moreLabel = steer ? `${EXPLORE_ROUND_DEFAULT} more, steered` : `${EXPLORE_ROUND_DEFAULT} more like this`;
  return (
    <div className="space-y-3">
      <nav aria-label="Path to this option" className="flex items-center gap-1.5 overflow-x-auto">
        <Link to="/explorer" aria-label="Board" title="Board" className={exploreIconClass}><LayoutGrid size={18} aria-hidden="true" /></Link>
        {path.map((step, index) => <Thumb key={step.filename} node={step} current={step.filename === filename} label={index === 0 ? 'Starting point' : `Step ${index}`} />)}
      </nav>

      {/* Enlarged, the tree takes the wide column and the picked image moves beside the controls. */}
      <div className={`grid grid-cols-1 gap-3 md:items-start ${treeLarge && treeMap ? 'lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]' : 'md:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]'}`}>
        {treeLarge && treeMap}
        {!(treeLarge && treeMap) && picked}
        <div className="min-w-0 space-y-2">
          {treeLarge && treeMap && picked}
          <form onSubmit={more} className="space-y-2">
            {!node.kind && (
              <select id={`${id}-kind`} aria-label="This image is" value={pickedKind} disabled={busy} onChange={(e) => setPickedKind(e.target.value)} className={exploreFieldClass}>
                {EXPLORE_KIND_IDS.map((key) => <option key={key} value={key}>{EXPLORE_KINDS[key].label}</option>)}
              </select>
            )}
            <div className={exploreBarClass}>
              <textarea id={`${id}-note`} aria-label="Steer the next options (optional)" rows={1} value={note} maxLength={EXPLORE_TEXT_MAX} disabled={busy}
                onChange={(e) => setNote(e.target.value)} placeholder="Steer (optional)" className={`${exploreBarFieldClass} field-sizing-content max-h-32`} />
              <button type="button" aria-label="Save to catalog" title="Save to catalog" aria-expanded={saving} onClick={() => setSaving((open) => !open)} className={exploreIconClass}>
                <Save size={18} aria-hidden="true" />
              </button>
              <button type="submit" disabled={busy || !!preview.error} data-pending={busy || undefined} aria-label={moreLabel} title={round.busy || moreLabel} className={exploreSendClass}>
                <Sparkles size={18} aria-hidden="true" />
              </button>
            </div>
            <ModelInputPreview preview={preview} prompt={steer} referencesIntro="The picked image is sent with the prompt as the image to vary." />
            {round.written && <SentPromptPanel {...round.written} />}
            {round.notice && <p role="status" className="text-sm text-port-warning">{round.notice}</p>}
            {round.error && <p role="alert" className="text-sm text-port-error">{round.error}</p>}
          </form>
          {saving && <ExplorerSaveForm node={node} kind={focusKind} onCancel={() => setSaving(false)} />}
          {!treeLarge && treeMap}
        </div>
      </div>

      {(deeper.length > 0 || round.pending.length > 0) && (
        <ExplorerMasonry label="Options from this image">
          <ExplorerPendingTiles pending={round.pending} onLanded={landed} onFailed={round.fail} />
          {deeper.map((child) => <ExplorerTile key={child.filename} node={child} badge={(children.get(child.filename) || []).length} />)}
        </ExplorerMasonry>
      )}
      {tree.truncated && <p role="status" className="text-xs text-port-warning">Tree too large to show at once. Open a deeper option to see its branch.</p>}
    </div>
  );
}
