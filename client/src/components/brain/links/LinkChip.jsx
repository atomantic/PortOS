import { useState } from 'react';
import { Link2, X, GripVertical } from '../../icons';
import SourceWatchButton from '../watches/SourceWatchButton.jsx';
import { isSafeHref } from '../../../lib/isSafeHref.js';
import { faviconUrl } from './bucketColors';

/**
 * A compact favicon + title button for a link inside a bucket.
 * Clicking opens the link in a new tab; the hover-revealed X removes it
 * from the bucket (does not delete the underlying link). `dragHandleProps`
 * (a dnd-kit `useDraggable` handle's `attributes`/`listeners`/ref, wired by
 * the caller so the drag id carries the chip's bucket + index) turns the
 * grip icon into the pointer/keyboard drag activator.
 */
export default function LinkChip({ link, onRemove, dragHandleProps, reorderControls, watch, onOpenWatch }) {
  const [iconFailed, setIconFailed] = useState(false);
  const hasSafeUrl = isSafeHref(link.url);
  const favicon = hasSafeUrl ? faviconUrl(link.url) : null;
  const LinkLabel = hasSafeUrl ? 'a' : 'span';

  return (
    <div className="group flex items-center gap-2 pl-1.5 pr-1 py-1 bg-port-bg border border-port-border rounded-md hover:border-port-accent/50 transition-colors max-w-full">
      {dragHandleProps && (
        <button
          type="button"
          ref={dragHandleProps.setActivatorNodeRef}
          {...dragHandleProps.attributes}
          {...dragHandleProps.listeners}
          className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 shrink-0 flex items-center justify-center touch-none text-gray-600 hover:text-gray-300 cursor-grab active:cursor-grabbing"
          aria-label={`Drag ${link.title}`}
          title="Drag to reorder or move to another bucket"
        >
          <GripVertical size={12} />
        </button>
      )}
      <LinkLabel
        {...(hasSafeUrl ? { href: link.url, target: '_blank', rel: 'noopener noreferrer', draggable: false } : {})}
        className="flex items-center gap-1.5 min-w-0 flex-1 text-sm text-gray-200 hover:text-white pointer-coarse:min-h-11"
        title={link.url}
      >
        {favicon && !iconFailed ? (
          <img
            src={favicon}
            alt=""
            width={16}
            height={16}
            draggable={false}
            className="shrink-0 rounded-sm"
            onError={() => setIconFailed(true)}
          />
        ) : (
          <Link2 size={14} className="shrink-0 text-gray-500" />
        )}
        <span className="truncate">{link.title}</span>
      </LinkLabel>
      {onOpenWatch && <SourceWatchButton source={link} watch={watch} onOpen={onOpenWatch} />}
      {reorderControls}
      {onRemove && (
        <button
          onClick={() => onRemove(link)}
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center shrink-0 p-0.5 text-gray-600 hover:text-port-error opacity-40 [@media(hover:hover)]:sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
          title="Remove from bucket" aria-label={`Remove ${link.title} from bucket`}
        >
          <X size={13} />
        </button>
      )}
    </div>
  );
}
