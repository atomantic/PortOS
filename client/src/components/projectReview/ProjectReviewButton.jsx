/**
 * The Request review header button for a Film or Music Video project; opens the review drawer, loaded on first open.
 */
import { Suspense, useState } from 'react';
import { ClipboardCheck } from '../icons';
import { lazyWithReload } from '../../lib/lazyWithReload';

const ProjectReviewDrawer = lazyWithReload(() => import('./ProjectReviewDrawer'));

/** `kind`: 'film' (a Writers Room work id) or 'music-video' (a project id). `compact` shows the icon only. */
export default function ProjectReviewButton({ kind, targetId, title, compact = false, className = 'port-studio-btn' }) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  return (
    <>
      <button type="button" className={`${className} inline-flex shrink-0 items-center gap-1 pointer-coarse:min-w-11`} title="Request review"
        onClick={() => { setLoaded(true); setOpen(true); }}>
        <ClipboardCheck size={15} aria-hidden="true" />
        <span className={compact ? 'sr-only' : undefined}>Request review</span>
      </button>
      {loaded && (
        <Suspense fallback={null}>
          <ProjectReviewDrawer open={open} onClose={() => setOpen(false)} kind={kind} targetId={targetId} title={title} />
        </Suspense>
      )}
    </>
  );
}
