import { Link } from '../../lib/router/index.js';
import { formatCount } from '../../lib/formatters';
import { GitBranch, Sparkles } from '../icons';
import { allFeaturesLocked, castFeatureSubject } from '../../../../server/lib/conceptExplorer/castFeatures.js';
import { EXPLORE_KINDS, EXPLORE_ROUND_DEFAULT, VARIATION_LEVELS } from '../../../../server/lib/conceptExplorer/conceptExplorer.js';
import MediaImage from '../MediaImage';
import useMediaJobProgress from '../../hooks/useMediaJobProgress';
import { useEffect, useId } from 'react';
import { BIBLE_LIMITS } from '../../lib/bibleLimits';
import RecordRenderPinRow from '../imageGen/RecordRenderPinRow';
import { DefaultModelRunsOn } from '../models/DefaultModelWidget';

export const imageSrc = (filename) => `/data/images/${encodeURIComponent(filename)}`;
export const explorePath = (filename) => `/explorer/${encodeURIComponent(filename)}`;
export const exploreButtonClass = 'min-h-11 inline-flex items-center justify-center gap-1.5 rounded border border-port-accent px-3 py-2 text-sm text-port-accent hover:bg-port-accent/10 disabled:opacity-40';
export const explorePrimaryClass = 'min-h-11 inline-flex items-center justify-center gap-1.5 rounded bg-port-accent px-4 py-2 text-sm font-medium text-white hover:bg-port-accent/80 disabled:opacity-50';
export const exploreIconClass = 'h-11 w-11 shrink-0 inline-flex items-center justify-center rounded-full text-gray-300 hover:bg-port-border/60 hover:text-white disabled:opacity-40';
export const exploreSendClass = 'h-11 w-11 shrink-0 inline-flex items-center justify-center rounded-full bg-port-accent text-white hover:bg-port-accent/80 disabled:opacity-40';
export const exploreBarClass = 'flex items-end gap-1.5';
export const exploreBarFieldClass = 'min-h-11 min-w-0 flex-1 resize-none rounded-3xl border border-port-border bg-port-bg px-4 py-2.5 text-sm text-white focus:border-port-accent focus:outline-none';
export const exploreFieldClass = 'w-full rounded border border-port-border bg-port-bg p-2 text-sm text-white focus:border-port-accent focus:outline-none';

const aspect = (node) => (node.width && node.height ? { aspectRatio: `${node.width} / ${node.height}` } : undefined);

/** Pinterest-style columns: tiles keep their own shape and flow down each column. */
export function ExplorerMasonry({ children, label, choices = false }) {
  return <ul aria-label={label} className={choices ? 'grid grid-cols-1 gap-3 sm:grid-cols-3' : 'columns-2 gap-2 sm:columns-3 lg:columns-4 xl:columns-5 [&>li]:mb-2 [&>li]:break-inside-avoid'}>{children}</ul>;
}

/** The image always navigates. Only the explicit pick button starts paid work. */
export function ExplorerTile({ node, caption, badge, onPick, round }) {
  const picking = round.picking === node.filename;
  const text = caption ?? node.variation ?? node.note ?? node.idea ?? '';
  return (
    <li className="min-w-0 space-y-1">
      <Link to={explorePath(node.filename)} aria-label={text ? `Explore: ${text}` : 'Explore this image'} title={text || undefined}
        className="group relative block overflow-hidden rounded-2xl bg-port-card transition-transform duration-150 hover:scale-[1.02] focus:outline-none focus-visible:ring-2 focus-visible:ring-port-accent">
        <MediaImage thumbnail src={imageSrc(node.filename)} alt={text || 'Explored option'} loading="lazy" style={aspect(node)} className="w-full object-cover" />
        {badge > 0 && <span className="port-media-overlay absolute right-2 top-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]">
          <GitBranch size={11} aria-hidden="true" /> {badge}</span>}
      </Link>
      {badge > 0 ? (
        <Link to={explorePath(node.filename)} className={`${exploreButtonClass} w-full flex-wrap`}>
          View {formatCount(badge)} {badge === 1 ? 'option' : 'options'}
        </Link>
      ) : (
        <button type="button" disabled={!!round.busy} onClick={() => onPick(node)}
          aria-label={`Pick + ${EXPLORE_ROUND_DEFAULT} · Generate from ${text || 'this image'}`}
          className={`${exploreButtonClass} w-full flex-wrap`}>
          {picking ? round.busy : <><Sparkles size={14} aria-hidden="true" /> Pick + {EXPLORE_ROUND_DEFAULT}</>}
        </button>
      )}
    </li>
  );
}

// The layout is a browser preference. A caption belongs only to this idea
// or the picked branch, never to the next unrelated character.
export const castSubject = (kind, options, name, features) => ({
  variationLevel: options.variationLevel,
  ...castFeatureSubject(kind, features),
  ...(kind === 'character' && options.castSheet && { castSheet: name.trim() ? { name: name.trim() } : {} }),
});

export function ExplorerVariation({ options, onChange, busy, features }) {
  const id = useId();
  const level = options.variationLevel;
  const label = VARIATION_LEVELS[level - 1];
  const locked = allFeaturesLocked(features);
  return (
    <div className="min-w-0 space-y-1 text-sm">
      <label htmlFor={id} className="flex flex-wrap items-center justify-between gap-1">
        Variation strength <span className="font-medium text-port-accent-text">{label}</span>
      </label>
      <input id={id} aria-label="Variation strength" aria-valuetext={label} aria-describedby={`${id}-help`}
        type="range" min="1" max={VARIATION_LEVELS.length} step="1" value={level} disabled={busy}
        onChange={event => onChange({ ...options, variationLevel: Number(event.target.value) })}
        className="block min-h-11 w-full min-w-0 accent-port-accent" />
      <div className="flex justify-between text-xs text-gray-400" aria-hidden="true"><span>Subtle</span><span>Radical</span></div>
      <p id={`${id}-help`} className="text-xs text-gray-400">
        {locked ? 'All features locked. Unlock a feature or choose Explore to see larger changes.'
          : `Pick + ${EXPLORE_ROUND_DEFAULT} generates ${EXPLORE_ROUND_DEFAULT} options at this strength. Select the image to browse.`}
      </p>
    </div>
  );
}

export function ExplorerCastSheet({ options, onOptionsChange, name, onNameChange, busy }) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <label htmlFor={id} className="inline-flex min-h-11 items-center gap-2">
        <input type="checkbox" id={id} checked={!!options.castSheet} disabled={busy}
          onChange={(event) => onOptionsChange({ ...options, castSheet: event.target.checked })} />
        Standard cast reference sheet
      </label>
      {options.castSheet && (
        <>
          <input id={`${id}-name`} aria-label="Sheet name" placeholder="Sheet name (optional)" disabled={busy}
            value={name} onChange={(event) => onNameChange(event.target.value)} maxLength={BIBLE_LIMITS.NAME_MAX}
            className={`${exploreFieldClass} min-h-11 min-w-0 flex-1 basis-44`} />
          <p className="w-full text-xs text-gray-400">Applies to every new cast option. Each sheet shows one face, a height ruler, a headless front view and a back view.</p>
        </>
      )}
    </div>
  );
}

/** Match the sheet layout, the picked image or the kind’s default size. */
export const exploreAspect = ({ kind, castSheet }, node) => {
  if (castSheet) return '3 / 2';
  const size = node?.width && node?.height ? node : EXPLORE_KINDS[kind]?.size;
  return size ? `${size.width} / ${size.height}` : '1 / 1';
};

// One option still rendering: a shimmering pin in the final shape, showing the
// live preview frame once the renderer sends one.
function ExplorerPendingTile({ option, onLanded, onFailed }) {
  const { status, progress, step, totalSteps, currentImage, filename, error } = useMediaJobProgress(option.jobId, { kind: 'image' });
  useEffect(() => { if (status === 'completed' && filename) onLanded(option, filename); }, [status, filename, option, onLanded]);
  useEffect(() => { if (status === 'failed' || status === 'canceled') onFailed(option.jobId, status, error); }, [status, error, option.jobId, onFailed]);
  const pct = Math.min(100, totalSteps ? Math.round((step / totalSteps) * 100) : Math.round((progress || 0) * 100));
  return (
    <li role="progressbar" aria-label={option.variation ? `Rendering: ${option.variation}` : 'Rendering option'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
      title={option.variation || undefined} style={{ aspectRatio: option.aspect || '1 / 1' }}
      className="explorer-rendering relative overflow-hidden rounded-2xl bg-port-card">
      {currentImage && <img src={`data:image/png;base64,${currentImage}`} alt="" className="absolute inset-0 h-full w-full object-cover opacity-70" />}
      <span className="absolute inset-x-0 bottom-0 h-1 bg-port-accent/80 transition-[width] duration-500" style={{ width: `${pct}%` }} />
    </li>
  );
}

// The writer can take longer than the render. Keep its state visible beside
// the submit button, including when the pending tiles are below the fold.
export function ExplorerRoundStatus({ round }) {
  const count = round.pending.length;
  const progress = round.busy || (count ? `${formatCount(count)} ${count === 1 ? 'option' : 'options'} pending` : '');
  return (
    <>
      {(progress || round.notice) && (
        <div role="status" className="space-y-1 text-sm">
          {progress && <p className="text-port-accent">{progress}</p>}
          {round.notice && <p className="text-port-warning">{round.notice}</p>}
        </div>
      )}
      {round.error && <p role="alert" className="text-sm text-port-error">{round.error}</p>}
    </>
  );
}

/** Options still rendering; each becomes a pin when its image lands. */
export function ExplorerPendingTiles({ pending, onLanded, onFailed }) {
  return pending.map((option) => <ExplorerPendingTile key={option.jobId} option={option} onLanded={onLanded} onFailed={onFailed} />);
}

/** The Explorer's settings: which image service renders options, and which model preset writes their prompts. */
export function ExplorerSettings({ options, onChange }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <RecordRenderPinRow idPrefix="explorer-service" label="Images" autoLabel="Default (Settings)"
        imageMode={options.imageMode} imageModelId={options.imageModelId} onChange={(pin) => onChange({ ...options, ...pin })} />
      <label htmlFor="explorer-vary" className="inline-flex min-h-11 items-center gap-2 text-xs text-gray-300">
        <input id="explorer-vary" type="checkbox" checked={options.vary} onChange={(e) => onChange({ ...options, vary: e.target.checked })} />
        Model writes prompts
      </label>
      {options.vary && <DefaultModelRunsOn label="Written by" />}
    </div>
  );
}
