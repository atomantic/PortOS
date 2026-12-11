import { Link } from '../../lib/router/index.js';
import { GitBranch } from '../icons';
import { EXPLORE_KINDS } from '../../../../server/lib/conceptExplorer/conceptExplorer.js';
import MediaImage from '../MediaImage';
import useMediaJobProgress from '../../hooks/useMediaJobProgress';
import { useEffect } from 'react';
import RecordRenderPinRow from '../imageGen/RecordRenderPinRow';
import { DefaultModelRunsOn } from '../DefaultModelWidget';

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
export function ExplorerMasonry({ children, label }) {
  return <ul aria-label={label} className="columns-2 gap-2 sm:columns-3 lg:columns-4 xl:columns-5 [&>li]:mb-2 [&>li]:break-inside-avoid">{children}</ul>;
}

/** One pin: the image alone, tap to dive into it. Its wording is the accessible name and tooltip. */
export function ExplorerTile({ node, caption, badge }) {
  const text = caption ?? node.variation ?? node.idea ?? '';
  return (
    <li>
      <Link to={explorePath(node.filename)} aria-label={text ? `Explore: ${text}` : 'Explore this image'} title={text || undefined}
        className="group relative block overflow-hidden rounded-2xl bg-port-card transition-transform duration-150 hover:scale-[1.02] focus:outline-none focus-visible:ring-2 focus-visible:ring-port-accent">
        <MediaImage thumbnail src={imageSrc(node.filename)} alt={text || 'Explored option'} loading="lazy" style={aspect(node)} className="w-full object-cover" />
        {badge > 0 && <span className="port-media-overlay absolute right-2 top-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]">
          <GitBranch size={11} aria-hidden="true" /> {badge}</span>}
      </Link>
    </li>
  );
}

/** The shape a round's options will land in: the picked image's, or the kind's default. */
export const exploreAspect = (kind, node) => {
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
