import { useEffect, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Star, Copy, Image as ImageIcon } from '../icons';
import MediaUsageList from './MediaUsageList';
import { formatDateNumeric } from '../../lib/formatters';
import { extractVideoSourceImages } from './lightboxMeta.js';

const COPYABLE_META = ['Codex session'];

export function PeerNotes({ others }) {
  if (!Array.isArray(others) || others.length === 0) return null;
  return (
    <div>
      <div className="mb-1">
        <span className="text-gray-500 uppercase tracking-wide text-xs">Notes from others</span>
      </div>
      <ul className="space-y-2">
        {others.map((o) => (
          <li key={o.instanceId} className="rounded border border-port-border bg-port-bg/50 p-2">
            <div className="flex items-center justify-between text-[10px] text-gray-500 mb-1">
              <span className="flex items-center gap-1.5 text-gray-300">
                {o.starred && <Star className="w-3 h-3 fill-current text-port-warning" />}
                <span>{o.authorName || 'Unknown'}</span>
              </span>
              <span>{formatDateNumeric(o.updatedAt)}</span>
            </div>
            {o.note && <p className="text-gray-200 whitespace-pre-wrap text-xs">{o.note}</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}

// Where this file is used, each row a link there (the shot, panel or record tab).
// `usages` comes from the pane's single useMediaUsages() subscription.
export function UsedIn({ usages, onClose }) {
  if (!usages?.length) return null;
  return (
    <div>
      <span className="block mb-1 text-gray-500 uppercase tracking-wide">Used in</span>
      <MediaUsageList usages={usages} onNavigate={onClose} />
    </div>
  );
}

// The media an upload was made from, each a link to it in Media History, or the timeline a video was rendered from.
export function MadeFrom({ item, onClose }) {
  const timelineId = item.raw?.timelineProjectId;
  if (!item.sourceKeys?.length && !timelineId) return null;
  return (
    <div>
      <span className="block mb-1 text-port-text-muted uppercase tracking-wide">Made from</span>
      <ul className="space-y-1">
        {timelineId && (
          <li>
            <Link to={`/media/timeline/${encodeURIComponent(timelineId)}`} onClick={onClose} className="text-port-accent hover:underline">Open timeline</Link>
          </li>
        )}
        {item.sourceKeys?.map((key) => (
          <li key={key}>
            <Link to={`/media/history?preview=${encodeURIComponent(key)}`} onClick={onClose} className="text-port-accent break-all hover:underline">
              {key.slice(key.indexOf(':') + 1)}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function NegativePrompt({ item, copy }) {
  if (!item.negativePrompt) return null;
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-gray-500 uppercase tracking-wide">Negative</span>
        <button
          type="button"
          onClick={() => copy(item.negativePrompt, 'Negative prompt')}
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 rounded text-gray-400 hover:text-white hover:bg-port-border/50"
          title="Copy negative prompt" aria-label="Copy negative prompt"
        >
          <Copy className="w-3 h-3" />
        </button>
      </div>
      <p className="text-gray-300 whitespace-pre-wrap">{item.negativePrompt}</p>
    </div>
  );
}

// Segmented control to swap between an image and its cleaned copies.
export function VariantSwitch({ item, variantGroup, onSelectVariant }) {
  if (!variantGroup || !onSelectVariant) return null;
  return (
    <div>
      <div className="text-gray-500 uppercase tracking-wide text-xs mb-1">View</div>
      <div className="flex items-stretch rounded overflow-hidden border border-port-border">
        {variantGroup.group.map((entry) => {
          const isActive = entry.item.filename === item.filename;
          return (
            <button
              key={entry.item.filename}
              type="button"
              onClick={() => { if (!isActive) onSelectVariant(entry.item); }}
              aria-pressed={isActive}
              className={`pointer-coarse:min-h-11 flex-1 px-2 py-1.5 text-xs border-r border-port-border last:border-r-0 transition-colors ${
                isActive
                  ? 'bg-port-accent text-port-on-accent cursor-default'
                  : 'bg-port-bg text-gray-300 hover:text-white hover:bg-port-border/50'
              }`}
            >
              {entry.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function VideoSourceImageCard({ filename, role, ephemeralUpload, unavailable, onBroken, onClose }) {
  const card = (
    <div className="rounded border border-port-border bg-port-bg/60 overflow-hidden flex flex-col">
      {unavailable ? (
        <div className="aspect-square flex flex-col items-center justify-center gap-1 p-1.5 text-center text-[10px] text-gray-500">
          <ImageIcon className="w-4 h-4 text-gray-500 shrink-0" />
          <span className="leading-tight">
            {ephemeralUpload ? 'Uploaded for render' : 'Not in gallery'}
          </span>
        </div>
      ) : (
        <img
          src={`/data/images/${encodeURIComponent(filename)}`}
          alt={`${role}: ${filename}`}
          loading="lazy"
          onError={() => onBroken(filename)}
          className="aspect-square w-full object-cover"
        />
      )}
      <div className="px-1.5 py-1 border-t border-port-border/50">
        <span className="block text-[10px] font-medium text-gray-300 truncate">{role}</span>
        <span className="block text-[9px] text-gray-500 truncate" title={filename}>
          {ephemeralUpload ? 'One-off upload' : filename}
        </span>
      </div>
    </div>
  );
  if (unavailable) {
    return <div title={`${role}: ${filename}`}>{card}</div>;
  }
  return (
    <Link
      to={`/media/history?preview=${encodeURIComponent(`image:${filename}`)}`}
      onClick={onClose}
      title={`Open ${role.toLowerCase()} (${filename})`}
      className="block rounded focus:outline-hidden focus:ring-2 focus:ring-port-accent hover:opacity-90 transition-opacity"
    >
      {card}
    </Link>
  );
}

export function VideoSourceImages({ item, onClose }) {
  const images = extractVideoSourceImages(item);
  const [broken, setBroken] = useState(() => new Set());
  useEffect(() => {
    setBroken(new Set());
  }, [item?.key]);
  if (!images.length) return null;
  const markBroken = (filename) => setBroken((prev) => new Set(prev).add(filename));
  return (
    <section aria-label="Source and reference images" className="space-y-1.5">
      <span className="block text-gray-500 uppercase tracking-wide text-xs">Source &amp; reference images</span>
      <div className="grid grid-cols-3 gap-2">
        {images.map(({ filename, role, ephemeralUpload }) => (
          <VideoSourceImageCard
            key={`${role}:${filename}`}
            filename={filename}
            role={role}
            ephemeralUpload={ephemeralUpload}
            unavailable={ephemeralUpload || broken.has(filename)}
            onBroken={markBroken}
            onClose={onClose}
          />
        ))}
      </div>
    </section>
  );
}

export function MetaList({ item, meta, copy }) {
  if (meta.length === 0) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      {meta.map(([k, v]) => {
        const copyable = (k === 'Seed' && item.seed != null) || COPYABLE_META.includes(k);
        return (
          <div key={k} className="contents">
            <dt className="text-gray-500">{k}</dt>
            <dd className="text-gray-200 break-all flex items-center gap-1.5">
              <span>{String(v)}</span>
              {copyable && (
                <button
                  type="button"
                  onClick={() => copy(String(v), k)}
                  className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-0.5 rounded text-gray-400 hover:text-white hover:bg-port-border/50"
                  title={`Copy ${k.toLowerCase()}`} aria-label={`Copy ${k.toLowerCase()}`}
                >
                  <Copy className="w-3 h-3" />
                </button>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
