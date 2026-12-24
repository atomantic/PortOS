/**
 * Request review for a Film or Music Video project: the drawer, loaded on first open, and Film's header button.
 */
import { Suspense, useState } from 'react';
import { ClipboardCheck } from '../icons';
import { lazyWithReload } from '../../lib/lazyWithReload';

const ProjectReviewDrawer = lazyWithReload(() => import('./ProjectReviewDrawer'));

/**
 * `show()` opens the review drawer for a caller with its own trigger; render `drawer` where it stays mounted.
 * `kind`: 'film' (a Writers Room work id) or 'music-video' (a project id).
 */
export function useProjectReviewDrawer({ kind, targetId, title }) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  return {
    show: () => { setLoaded(true); setOpen(true); },
    drawer: loaded && (
      <Suspense fallback={null}>
        <ProjectReviewDrawer open={open} onClose={() => setOpen(false)} kind={kind} targetId={targetId} title={title} />
      </Suspense>
    ),
  };
}

export default function ProjectReviewButton({ kind, targetId, title, className = 'port-studio-btn' }) {
  const { show, drawer } = useProjectReviewDrawer({ kind, targetId, title });
  return (
    <>
      <button type="button" className={`${className} inline-flex shrink-0 items-center gap-1 pointer-coarse:min-w-11`} title="Request review" onClick={show}>
        <ClipboardCheck size={15} aria-hidden="true" />
        <span>Request review</span>
      </button>
      {drawer}
    </>
  );
}
