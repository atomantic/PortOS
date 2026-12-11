import { Link } from '../../lib/router/index.js';
import { GitBranch } from '../icons';
import MediaImage from '../MediaImage';
import MediaJobThumb from '../pipeline/MediaJobThumb';
import RecordRenderPinRow from '../imageGen/RecordRenderPinRow';
import { DefaultModelRunsOn } from '../DefaultModelWidget';

export const imageSrc = (filename) => `/data/images/${encodeURIComponent(filename)}`;
export const explorePath = (filename) => `/explorer/${encodeURIComponent(filename)}`;
export const exploreButtonClass = 'min-h-11 inline-flex items-center justify-center gap-1.5 rounded border border-port-accent px-3 py-2 text-sm text-port-accent hover:bg-port-accent/10 disabled:opacity-40';
export const explorePrimaryClass = 'min-h-11 inline-flex items-center justify-center gap-1.5 rounded bg-port-accent px-4 py-2 text-sm font-medium text-white hover:bg-port-accent/80 disabled:opacity-50';
export const exploreFieldClass = 'w-full rounded border border-port-border bg-port-bg p-2 text-sm text-white focus:border-port-accent focus:outline-none';

const aspect = (node) => (node.width && node.height ? { aspectRatio: `${node.width} / ${node.height}` } : undefined);

/** Pinterest-style columns: tiles keep their own shape and flow down each column. */
export function ExplorerMasonry({ children, label }) {
  return <ul aria-label={label} className="columns-2 gap-2 sm:columns-3 lg:columns-4 xl:columns-5 [&>li]:mb-2 [&>li]:break-inside-avoid">{children}</ul>;
}

/** One image on the board: tap to dive into it. */
export function ExplorerTile({ node, caption, badge }) {
  const text = caption ?? node.variation ?? node.idea ?? '';
  return (
    <li>
      <Link to={explorePath(node.filename)} aria-label={text ? `Explore: ${text}` : 'Explore this image'}
        className="group relative block overflow-hidden rounded-lg border border-port-border bg-port-card focus:outline-none focus-visible:border-port-accent">
        <MediaImage thumbnail src={imageSrc(node.filename)} alt={text || 'Explored option'} loading="lazy" style={aspect(node)} className="w-full object-cover" />
        {badge > 0 && <span className="port-media-overlay absolute right-1.5 top-1.5 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]">
          <GitBranch size={11} aria-hidden="true" /> {badge}</span>}
        {text && <span className="block p-2 text-[11px] leading-snug text-gray-300 line-clamp-3">{text}</span>}
      </Link>
    </li>
  );
}

/** Options still rendering; each becomes a tile when its image lands. */
export function ExplorerPendingTiles({ pending, onLanded, onFailed }) {
  return pending.map((p) => (
    <li key={p.jobId} className="overflow-hidden rounded-lg border border-port-border bg-port-card">
      <MediaJobThumb jobId={p.jobId} label="Option" size="fill" rounded={false}
        onFilename={(filename) => onLanded(p, filename)}
        onStatus={(status, reason) => { if (status === 'failed' || status === 'canceled') onFailed(p.jobId, status, reason); }} />
      {p.variation && <p className="p-2 text-[11px] leading-snug text-gray-400 line-clamp-3">{p.variation}</p>}
    </li>
  ));
}

/** The Explorer's settings: which image service renders options, and which model preset writes their prompts. */
export function ExplorerSettings({ options, onChange }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <RecordRenderPinRow idPrefix="explorer-service" label="Image service" autoLabel="Default (Settings)"
        imageMode={options.imageMode} imageModelId={options.imageModelId} onChange={(pin) => onChange({ ...options, ...pin })} />
      <label htmlFor="explorer-vary" className="inline-flex min-h-11 items-center gap-2 text-xs text-gray-300">
        <input id="explorer-vary" type="checkbox" checked={options.vary} onChange={(e) => onChange({ ...options, vary: e.target.checked })} />
        A model writes each option&apos;s prompt
      </label>
      {options.vary && <DefaultModelRunsOn label="Prompts written by" />}
    </div>
  );
}
