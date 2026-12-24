/**
 * Character asset collection (#2931, phase 3 of the #2930 UX overhaul).
 *
 * Replaces the flat "group by first path segment" dump with a role-grouped
 * collection carrying a lifecycle status badge per asset, and puts the two
 * actions you actually want on the cards that can use them:
 *
 *   - **Regenerate** — re-fires the workflow action that produced this asset
 *     (walk generate for a strip/frame/animation, reference generate for an
 *     anchor), gated on the same in-flight state the workflow itself uses.
 *   - **Edit in Loop Trimmer** — opens the trimmer for the owning run.
 *
 * `ReferenceWorkflow` / `WalkWorkflow` / `PublishWorkflow` stay the
 * authoritative surfaces: this view links INTO them (the trim request is
 * routed back up to WalkWorkflow's panel) rather than duplicating their state.
 */

import { useMemo, useState } from 'react';
import { FolderOpen, RefreshCw, Scissors, Sparkles, Film, FileJson } from '../icons';
import AccessibleVideo from '../AccessibleVideo.jsx';
import AssetInspector from './AssetInspector.jsx';
import CorrectionNote, { CorrectionToggleButton } from './CorrectionNote.jsx';
import SpritePreview from './SpritePreview.jsx';
import { hasSpritePreview, isVideoAsset, assetVersionToken, spriteAssetUrl } from './spriteAssets.js';
import { groupSpriteAssetsByRole } from '../../lib/spriteFacets.js';
import { formatBytes } from '../../lib/formatters.js';

// Status → badge tone. Kept here rather than in the pure facet module so the
// classifier stays free of presentation concerns.
const STATUS_TONE = {
  runtime: 'bg-port-accent/20 text-port-accent border-port-accent/40',
  approved: 'bg-port-success/20 text-port-success border-port-success/40',
  candidate: 'bg-port-warning/20 text-port-warning border-port-warning/40',
  superseded: 'bg-port-bg text-gray-500 border-port-border',
  rejected: 'bg-port-error/20 text-port-error border-port-error/40',
  source: 'bg-port-bg text-gray-400 border-port-border',
};

function StatusBadge({ status }) {
  return (
    <span className={`inline-block px-1 rounded-sm border text-[9px] leading-4 ${STATUS_TONE[status] || STATUS_TONE.source}`}>
      {status}
    </span>
  );
}

function AssetCard({ recordId, asset, actions, corrections, onCorrectionChange, onInspect }) {
  const { facets } = asset;
  const name = asset.path.split('/').pop();
  const regenerate = actions?.regenerateFor(asset);
  const trim = actions?.trimFor(asset);
  // A runtime atlas carries its per-version sidecar manifest. Rather
  // than a standalone "Manifests" group of lookalike JSON cards, the atlas card
  // links to its own build metadata — geometry, chroma key, provenance.
  const manifest = asset.manifest;

  // Inline correction note (#2964, extended to walk cards by #3134): a re-roll
  // can carry the same correction the authoritative workflow surface drives, so
  // a note typed on either surface is visible on both and rides the re-roll.
  // Every actionable regenerate names its own key in the page-owned map —
  // `correctionKey` — so an anchor (still-image) note can never leak into a walk
  // (video) re-roll. Non-character records (no `onCorrectionChange`) and assets
  // with no regenerate action never show the affordance.
  const correctionKey = regenerate?.correctionKey || null;
  const canCorrect = Boolean(correctionKey && onCorrectionChange);
  const correctionValue = canCorrect ? (corrections?.[correctionKey] || '') : '';
  const [noteOpen, setNoteOpen] = useState(Boolean(correctionValue));

  return (
    <div className="bg-port-bg border border-port-border rounded p-1 space-y-1">
      {isVideoAsset(asset) ? (
        <div className="relative" title={asset.path}>
          {/* A raw grok clip carries its own magenta matte (not transparent),
              so no checkerboard behind it, matching WalkWorkflow's inline clip. */}
          <AccessibleVideo
            src={spriteAssetUrl(recordId, asset.path, assetVersionToken(asset))}
            className="w-full h-20 object-cover rounded bg-port-bg"
            wrapperClassName="w-full"
            autoPlay
            loop
            muted
            playsInline
            aria-label={`preview of ${name}`}
          />
          <button
            type="button"
            onClick={() => onInspect(asset)}
            className="block w-full text-left rounded hover:opacity-80 after:absolute after:inset-0 after:content-['']"
          >
            <span className="block text-[10px] text-gray-500 truncate">{name}</span>
            <span className="flex items-center gap-1 text-[10px] text-gray-600">
              <StatusBadge status={facets.status} />
              {formatBytes(asset.size)}
            </span>
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => onInspect(asset)}
          className="block w-full text-left rounded hover:opacity-80"
          title={asset.path}
        >
          {hasSpritePreview(asset) && (
            <SpritePreview recordId={recordId} path={asset.path} version={assetVersionToken(asset)} className="h-20 rounded" />
          )}
          <span className="block text-[10px] text-gray-500 truncate">{name}</span>
          <span className="flex items-center gap-1 text-[10px] text-gray-600">
            <StatusBadge status={facets.status} />
            {hasSpritePreview(asset) ? `${asset.width}×${asset.height}` : formatBytes(asset.size)}
          </span>
        </button>
      )}
      {(regenerate || trim || manifest) && (
        <div className="flex gap-1">
          {regenerate && (
            <button
              type="button"
              onClick={regenerate.onClick}
              disabled={regenerate.disabled}
              title={regenerate.title}
              className="flex-1 flex items-center justify-center gap-1 px-1 py-0.5 text-[10px] pointer-coarse:min-h-11 bg-port-card border border-port-border rounded text-gray-300 hover:border-port-accent disabled:opacity-40"
            >
              {regenerate.pending
                ? <RefreshCw className="w-3 h-3 animate-spin" />
                : regenerate.kind === 'reference' ? <Sparkles className="w-3 h-3" /> : <Film className="w-3 h-3" />}
              {regenerate.pending ? 'Rendering…' : 'Regenerate'}
            </button>
          )}
          {canCorrect && (
            <CorrectionToggleButton
              open={noteOpen}
              onToggle={() => setNoteOpen((o) => !o)}
              hasValue={Boolean(correctionValue.trim())}
              label={name}
            />
          )}
          {trim && (
            <button
              type="button"
              onClick={trim.onClick}
              title="Edit in Loop Trimmer"
              aria-label={`Edit ${name} in Loop Trimmer`}
              className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-1.5 py-0.5 text-[10px] bg-port-card border border-port-border rounded text-gray-300 hover:border-port-accent"
            >
              <Scissors className="w-3 h-3" />
            </button>
          )}
          {manifest && (
            <button
              type="button"
              onClick={() => onInspect(manifest)}
              title="View the atlas build manifest — geometry, chroma key, and provenance the compiler recorded"
              aria-label={`View build manifest for ${name}`}
              className="flex-1 flex items-center justify-center gap-1 px-1 py-0.5 text-[10px] pointer-coarse:min-h-11 bg-port-card border border-port-border rounded text-gray-300 hover:border-port-accent"
            >
              <FileJson className="w-3 h-3" /> Manifest
            </button>
          )}
        </div>
      )}
      {canCorrect && noteOpen && (
        <CorrectionNote
          noteKey={correctionKey}
          value={correctionValue}
          onChange={onCorrectionChange}
          ariaLabel={`Correction guidance for the ${regenerate.correctionLabel || correctionKey}`}
          placeholder={regenerate.correctionPlaceholder}
          className="text-[10px]"
        />
      )}
    </div>
  );
}

/**
 * `actions` is null for a non-character record (props families have no walk /
 * reference workflow to re-fire). Shape:
 *   { regenerateFor(asset) → { kind, disabled, pending, title, onClick, direction? } | null,
 *     trimFor(asset)       → { onClick } | null }
 *
 * `corrections` / `onCorrectionChange` (#2964) are the page-owned per-direction
 * anchor correction map and its setter, shared with `ReferenceWorkflow` so a
 * note typed on an anchor card is visible on the reference-workflow grid (and
 * vice versa) and rides the re-roll as `correctionPrompt`. Both are null for a
 * non-character record.
 *
 * `approvedRunIds` (#2938) is the set of run ids the walk selection has
 * approved. A run's strip/frames never move on approval — approval lives in
 * `walk.selection.directions[dir]`, not the path — so `spriteFacets.js` (a pure
 * PATH classifier) still reads their status as `candidate`. This is the ONE
 * facet that needs the record's live selection state, so the enrichment lands
 * here in the caller: an asset whose `runId` is an approved run is promoted to
 * `approved` for its badge, keeping the classifier free of workflow state.
 */
export default function AssetCollection({
  recordId, assets, actions = null, approvedRunIds,
  corrections = null, onCorrectionChange = null, onDeleted = null,
}) {
  const [inspecting, setInspecting] = useState(null);
  const groups = useMemo(() => {
    const grouped = groupSpriteAssetsByRole(assets);
    if (!approvedRunIds || approvedRunIds.size === 0) return grouped;
    return grouped.map((group) => ({
      ...group,
      assets: group.assets.map((row) => (
        row.facets.status === 'candidate' && row.facets.runId && approvedRunIds.has(row.facets.runId)
          ? { ...row, facets: { ...row.facets, status: 'approved' } }
          : row
      )),
    }));
  }, [assets, approvedRunIds]);

  return (
    <div className="space-y-4">
      {groups.map(({ role, label, assets: rows }) => (
        <div key={role}>
          <h4 className="flex items-center gap-1.5 text-sm font-semibold text-gray-300 mb-2">
            <FolderOpen className="w-4 h-4" /> {label}
            <span className="text-xs text-gray-500 font-normal">({rows.length})</span>
          </h4>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2">
            {/* Two kinds of card button, by design: the WORKFLOW actions
                (Regenerate / Trim) are gated solely by the `actions` resolvers,
                which return null for an asset they can't act on — no second
                role allow-list to drift. The atlas "Manifest" button is
                separate: a pure inspect affordance driven by `asset.manifest`
                (attached in groupSpriteAssetsByRole), needing none of the live
                workflow state `actions` carries. */}
            {rows.map((asset) => (
              <AssetCard
                key={asset.path}
                recordId={recordId}
                asset={asset}
                actions={actions}
                corrections={corrections}
                onCorrectionChange={onCorrectionChange}
                onInspect={setInspecting}
              />
            ))}
          </div>
        </div>
      ))}
      <AssetInspector
        recordId={recordId}
        asset={inspecting}
        onClose={() => setInspecting(null)}
        onDeleted={onDeleted}
      />
    </div>
  );
}
