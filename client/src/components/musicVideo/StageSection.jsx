import { useEffect, useRef, useState } from 'react';
import { ChevronRight } from '../icons';
import { useRenderOnFirstOpen } from './hooks/useRenderOnFirstOpen.js';

/**
 * A stage panel group that folds away: a native `<details>` (so it works
 * without script and reads as a disclosure to assistive tech) with a short (two-line at most)
 * summary beside the title, collapsed unless `defaultOpen`. The summary row is
 * the 44px tap target on a phone. `defaultOpen` sets the first state; a later
 * false → true change unfolds it (something now needs the director), but props
 * never fold it — only the director closes an open section.
 *
 * The children render when the section is first opened (`defaultOpen`, a URL fragment naming
 * `id` or one of `anchors`, or the director) and stay mounted after, so a closed section is
 * not in the DOM and a reopened one keeps what was typed. `anchors` lists ids of elements
 * inside the section that a link may target: the page opens the section that declares one.
 * `keepMounted` renders the children even while folded, for a child that must run closed
 * (a form control that native validation has to reach).
 */
export default function StageSection({ id, title, summary = null, defaultOpen = false, anchors = null, keepMounted = false, children, className = '' }) {
  const ref = useRef(null);
  const [initialOpen] = useState(defaultOpen);
  const previous = useRef(defaultOpen);
  const { rendered, reveal, foldProps } = useRenderOnFirstOpen({ open: defaultOpen || keepMounted, ids: [id, ...(anchors || [])] });
  useEffect(() => {
    if (defaultOpen && !previous.current && ref.current) { ref.current.open = true; reveal(); }
    previous.current = defaultOpen;
  }, [defaultOpen, reveal]);
  return (
    <details ref={ref} id={id} open={initialOpen || undefined} data-anchors={anchors?.join(' ')} {...foldProps} className={`group min-w-0 rounded-lg border border-port-border bg-port-card ${className}`}>
      <summary className="flex min-h-[44px] cursor-pointer select-none items-center gap-2 px-3 py-2 marker:content-none [&::-webkit-details-marker]:hidden">
        <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-port-text-muted transition-transform group-open:rotate-90" />
        <span className="shrink-0 text-sm font-medium">{title}</span>
        {summary && <span className="min-w-0 line-clamp-2 break-words text-xs text-port-text-muted">{summary}</span>}
      </summary>
      <div className="min-w-0 space-y-2 px-3 pb-3">{rendered && children}</div>
    </details>
  );
}
