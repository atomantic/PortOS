import { X } from '../icons';
import MediaImage from '../MediaImage';

// No iOS image callout or text selection, so a long-press opens the large preview instead.
export const REFERENCE_CHIP = 'inline-flex min-h-[44px] max-w-full select-none items-center gap-1 rounded border border-port-border bg-port-bg px-2 text-xs hover:bg-port-border/40 disabled:opacity-50 [-webkit-touch-callout:none] pointer-fine:sm:min-h-[32px]';

/**
 * One picture a shot sends with its render: its thumbnail, name and why it stays behind, with a button to leave it out.
 * `surface` holds the pointer handlers that open its large preview.
 */
export default function ShotReferenceChip({ filename, name, note = '', removeLabel, disabled = false, onRemove = null, surface = null }) {
  const file = encodeURIComponent(filename);
  return (
    <li title={name} className={`${REFERENCE_CHIP} ${onRemove ? 'pr-0.5' : ''}`} {...surface}>
      <MediaImage thumbnail src={`/data/images/${file}`} fallbackSrc={`/data/image-refs/${file}`} alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
      <span className="max-w-[10rem] truncate">{name}{note ? ` · ${note}` : ''}</span>
      {onRemove && (
        <button type="button" aria-label={removeLabel} disabled={disabled} onClick={onRemove}
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex min-h-[40px] min-w-[32px] items-center justify-center rounded hover:bg-port-border sm:min-h-[28px] sm:min-w-[24px]">
          <X size={12} aria-hidden="true" />
        </button>
      )}
    </li>
  );
}
