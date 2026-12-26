/**
 * Request review for a Film or Music Video project: the drawer, loaded on first open, and Film's header button.
 */
import { Suspense, useState } from 'react';
import { ClipboardCheck } from '../icons';
import { lazyWithReload } from '../../lib/lazyWithReload';

const ProjectReviewDrawer = lazyWithReload(() => import('./ProjectReviewDrawer'));

/** The review drawer for a caller with its own trigger. It loads when it first opens and stays mounted, so a typed note survives closing it. */
export function LazyProjectReviewDrawer(props) {
  const [loaded, setLoaded] = useState(false);
  if (props.open && !loaded) setLoaded(true);
  return loaded && <Suspense fallback={null}><ProjectReviewDrawer {...props} /></Suspense>;
}

/** `kind`: 'film' (a Writers Room work id) or 'music-video' (a project id). */
export default function ProjectReviewButton({ kind, targetId, title, className = 'port-studio-btn' }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={`${className} inline-flex shrink-0 items-center gap-1 pointer-coarse:min-w-11`} title="Request review" onClick={() => setOpen(true)}>
        <ClipboardCheck size={15} aria-hidden="true" />
        <span>Request review</span>
      </button>
      <LazyProjectReviewDrawer open={open} onClose={() => setOpen(false)} kind={kind} targetId={targetId} title={title} />
    </>
  );
}
