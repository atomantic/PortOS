import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { LayoutGrid, Save, Sparkles } from '../icons';
import { EXPLORE_KINDS, EXPLORE_KIND_IDS, EXPLORE_ROUND_DEFAULT, EXPLORE_TEXT_MAX, VARIATION_LEVELS, exploreTreeIndex } from '../../../../server/lib/conceptExplorer/conceptExplorer.js';
import { getExploreTree, previewExploreRound } from '../../services/apiExplorer';
import { formatCount } from '../../lib/formatters';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../../lib/safeStorage';
import { useMediaCompletionRefresh } from '../../hooks/useMediaCompletionRefresh';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import ModelInputPreview from '../media/ModelInputPreview';
import SentPromptPanel from '../media/SentPromptPanel';
import MediaImage from '../MediaImage';
import ListLoadError from '../ui/ListLoadError';
import PageSkeleton from '../ui/PageSkeleton';
import ExplorerCastFeatures, { FeatureSummary } from './ExplorerCastFeatures';
import useExploreRound from './useExploreRound';
import ExplorerSaveForm from './ExplorerSaveForm';
import ExplorerTreeMap from './ExplorerTreeMap';
import {
  ExplorerCastSheet, ExplorerMasonry, ExplorerPendingTiles, ExplorerRoundStatus, ExplorerTile, ExplorerVariation, exploreAspect, exploreBarClass, exploreBarFieldClass, exploreButtonClass, exploreFieldClass, exploreIconClass, explorePath, exploreSendClass, imageSrc, castSubject,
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
export default function ExplorerFocus({ filename, kind, options, onOptionsChange }) {
  const id = useId();
  const trail = useRef(null);
  const [tree, setTree] = useState(() => startingTree(filename));
  const [treeLarge, setTreeLarge] = useState(() => safeReadJsonStorage(TREE_LARGE_KEY, false) === true);
  const toggleTreeLarge = () => setTreeLarge((large) => { safeWriteJsonStorage(TREE_LARGE_KEY, !large); return !large; });
  const [attempt, setAttempt] = useState(0);
  useMediaCompletionRefresh({ onImageCompleted: () => setAttempt((n) => n + 1) });
  const [featureDraft, setFeatureDraft] = useState(null);
  const [sheetName, setSheetName] = useState(null);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  // An image never explored before has no kind yet: the user says what it is.
  const [pickedKind, setPickedKind] = useState(kind);
  const round = useExploreRound(filename);

  useEffect(() => {
    let live = true;
    // ExplorerFocus is keyed by filename. Keep the current tree visible on refresh.
    getExploreTree(filename, { silent: true })
      .then((result) => { if (live) setTree({ state: 'ready', nodes: result.nodes, error: null, truncated: result.truncated }); })
      .catch((error) => { if (live) setTree({ ...LOADING, state: 'error', error }); });
    return () => { live = false; };
  }, [filename, attempt]);

  useEffect(() => { if (tree.state === 'ready') lastTree = tree; }, [tree]);
  const { path, children, byName } = useMemo(() => exploreTreeIndex(tree.nodes, filename), [tree.nodes, filename]);
  useEffect(() => {
    const bar = trail.current;
    if (bar) bar.scrollLeft = bar.scrollWidth;
  }, [path.length]);
  const node = byName.get(filename) || null;
  const deeper = children.get(filename) || [];
  const focusKind = node?.kind || pickedKind;
  const render = { imageMode: options.imageMode, imageModelId: options.imageModelId, referenceImageFiles: [] };
  const steer = note.trim();
  const features = featureDraft ?? node?.castFeatures ?? {};
  const captionName = sheetName ?? node?.castSheet?.name ?? '';
  const branchOptions = { ...options, castSheet: options.castSheet ?? !!node?.castSheet };
  const subject = { kind: focusKind, parent: filename, ...castSubject(focusKind, branchOptions, captionName, features), ...(steer ? { note: steer } : {}) };
  const overLimit = isTextOverLimit(note, EXPLORE_TEXT_MAX);
  const preview = useModelInputPreview(previewExploreRound, { ...subject, ...render }, { enabled: !!node && !overLimit });
  const busy = !!round.busy;

  const more = async (event) => {
    event.preventDefault();
    if (busy || overLimit) return;
    if (await round.start(subject, render, { vary: options.vary, aspect: exploreAspect(subject, node) })) setNote('');
  };
  const { drop } = round;
  // The landed option joins the tree at once; the server records the same lineage.
  const landed = useCallback((option, landedFilename) => {
    setTree((prev) => (prev.nodes.some((n) => n.filename === landedFilename) ? prev
      : { ...prev, nodes: [...prev.nodes, { filename: landedFilename, parent: filename, kind: focusKind, idea: node?.idea || null, note: option.note || null, castFeatures: option.castFeatures, variationLevel: option.variationLevel, castSheet: option.castSheet, variation: option.variation || null }] }));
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

  const caption = node.variation || node.note || node.idea || '';
  const treeMap = tree.nodes.length > 1 && <ExplorerTreeMap nodes={tree.nodes} focus={filename} path={path} large={treeLarge} onToggleSize={toggleTreeLarge} />;
  const picked = (
    <MediaImage src={imageSrc(filename)} alt={caption || 'Picked option'} title={caption || undefined}
      className={`mx-auto max-w-full rounded-2xl object-contain ${treeLarge && treeMap ? 'max-h-[40vh]' : 'max-h-[46vh] md:max-h-[64vh]'}`} />
  );
  const moreLabel = steer || subject.castFeatures ? `${EXPLORE_ROUND_DEFAULT} more, steered` : `${EXPLORE_ROUND_DEFAULT} more like this`;
  return (
    <div className="space-y-3">
      <nav aria-label="Path to this option" className="flex items-center gap-1.5">
        <Link to="/explorer" aria-label="Board" title="Board" className={exploreIconClass}><LayoutGrid size={18} aria-hidden="true" /></Link>
        <div ref={trail} className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
          {path.map((step, index) => <Thumb key={step.filename} node={step} current={step.filename === filename} label={index === 0 ? 'Starting point' : `Step ${index}`} />)}
        </div>
        {path.length > 1 && <span className="shrink-0 text-xs text-gray-400">Step {formatCount(path.length - 1)}</span>}
      </nav>

      {/* Enlarged, the tree takes the wide column and the picked image moves beside the controls. */}
      <div className={`grid grid-cols-1 gap-3 md:items-start ${treeLarge && treeMap ? 'lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]' : 'md:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]'}`}>
        {treeLarge && treeMap}
        {!(treeLarge && treeMap) && picked}
        <div className="min-w-0 space-y-2">
          {treeLarge && treeMap && picked}
          {(node.note || node.variation || node.castFeatures || node.variationLevel) && (
            <details key={filename} className="text-sm [overflow-wrap:anywhere]">
              <summary className="cursor-pointer py-2 text-port-accent">How this option was made</summary>
              {node.variationLevel && <p>Variation strength · {VARIATION_LEVELS[node.variationLevel - 1]}</p>}
              <FeatureSummary features={node.castFeatures} showHints />
              {node.note && <p className="mb-2 whitespace-pre-wrap"><strong>Your direction</strong> {node.note}</p>}
              {node.variation && <p className="whitespace-pre-wrap"><strong>Variation</strong> {node.variation}</p>}
            </details>
          )}
          <form onSubmit={more} className="space-y-2">
            {!node.kind && (
              <select id={`${id}-kind`} aria-label="This image is" value={pickedKind} disabled={busy} onChange={(e) => setPickedKind(e.target.value)} className={exploreFieldClass}>
                {EXPLORE_KIND_IDS.map((key) => <option key={key} value={key}>{EXPLORE_KINDS[key].label}</option>)}
              </select>
            )}
            <div className={exploreBarClass}>
              <div className="min-w-0 flex-1"><LimitedTextarea id={`${id}-note`} aria-label="Steer the next options (optional)" rows={1} value={note} limit={EXPLORE_TEXT_MAX} disabled={busy}
                onChange={(e) => setNote(e.target.value)} placeholder="Steer (optional)" className={`${exploreBarFieldClass} field-sizing-content max-h-32`} /></div>
              <button type="button" aria-label="Save to catalog" title="Save to catalog" aria-expanded={saving} onClick={() => setSaving((open) => !open)} className={exploreIconClass}>
                <Save size={18} aria-hidden="true" />
              </button>
              <button type="submit" disabled={busy || overLimit || !!preview.error} data-pending={busy || undefined} aria-label={moreLabel} title={round.busy || moreLabel} className={exploreSendClass}>
                <Sparkles size={18} aria-hidden="true" />
              </button>
            </div>
            {focusKind === 'character' && <ExplorerCastSheet options={branchOptions} onOptionsChange={onOptionsChange} name={captionName} onNameChange={setSheetName} busy={busy} />}
            {focusKind === 'character' && <ExplorerCastFeatures features={features} onChange={setFeatureDraft} busy={busy} branch />}
            <ExplorerVariation options={options} onChange={onOptionsChange} busy={busy} features={features} />
            <ExplorerRoundStatus round={round} />
            <ModelInputPreview preview={preview} prompt={steer} referencesIntro="The picked image is sent with the prompt as the image to vary." />
            {round.written && <SentPromptPanel {...round.written} />}
          </form>
          {saving && <ExplorerSaveForm node={node} kind={focusKind} onCancel={() => setSaving(false)} />}
          {!treeLarge && treeMap}
        </div>
      </div>

      {(deeper.length > 0 || round.pending.length > 0) && (
        <ExplorerMasonry choices label="Options from this image">
          <ExplorerPendingTiles pending={round.pending} onLanded={landed} onFailed={round.fail} />
          {deeper.map((child) => <ExplorerTile key={child.filename} node={child} badge={(children.get(child.filename) || []).length}
            round={round} onPick={pickedNode => round.pick(pickedNode, options, { features: featureDraft, note: steer, name: sheetName })} />)}
        </ExplorerMasonry>
      )}
      {tree.truncated && <p role="status" className="text-xs text-port-warning">Tree too large to show at once. Open a deeper option to see its branch.</p>}
    </div>
  );
}
