import TakeMediaImage from '../TakeMediaImage.jsx';
import { Ban, Film, Star } from '../../icons';

/**
 * One file on a pool contact sheet. The caller says what it is (`name`, spoken
 * first), its top-left `badge`, its "Used on …" label, an optional `clip` badge
 * and the focus props its grid needs; mark, pending delete and prompt are added here.
 * `stateLast` speaks the mark and pending delete after the prompt instead of before it.
 */
export default function PoolTile({ item, name, badge = null, used = null, clip = null, stateLast = false, selected, onClick, ...focusProps }) {
  const state = `${item.mark ? `, ${item.mark}` : ''}${item.pendingDelete ? ', delete pending' : ''}`;
  const prompt = item.prompt ? `: ${item.prompt.slice(0, 80)}` : '';
  return (
    <button type="button" onClick={onClick} aria-pressed={selected} {...focusProps}
      aria-label={`${name}${used ? `, ${used.toLowerCase()}` : ''}${stateLast ? `${prompt}${state}` : `${state}${prompt}`}`}
      className={`relative block w-full overflow-hidden rounded border ${selected ? 'border-port-accent ring-2 ring-port-accent' : 'border-port-border'} ${item.mark === 'bad' ? 'opacity-50' : ''}`}>
      <TakeMediaImage take={item} alt="" loading="lazy" className="block aspect-video w-full bg-black object-cover" />
      {badge && <span className="port-media-overlay-strong absolute left-1 top-1 rounded px-1 text-[10px] leading-tight">{badge}</span>}
      {item.mark && (
        <span className={`port-media-overlay-strong absolute right-1 top-1 rounded px-0.5 ${item.mark === 'bad' ? 'text-port-error' : 'text-port-warning'}`}>
          {item.mark === 'bad' ? <Ban size={11} aria-label="bad" /> : <Star size={11} aria-label="ingredient" />}
        </span>
      )}
      {item.pendingDelete && <span className="port-media-overlay-strong absolute bottom-6 left-1 rounded px-1 text-[10px] leading-tight text-port-warning">Delete pending</span>}
      {!item.ownFrame && item.inUseBy?.length > 0 && (
        <span className="port-media-overlay-strong absolute bottom-1 left-1 rounded px-1 text-[10px] leading-tight">In use</span>
      )}
      {clip && (
        <span className="port-media-overlay-strong absolute bottom-1 right-1 inline-flex items-center gap-0.5 rounded px-1 text-[10px] leading-tight">
          <Film size={10} aria-hidden="true" />{clip}
        </span>
      )}
    </button>
  );
}
