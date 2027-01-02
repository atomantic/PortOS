import { useRef, useState } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { duplicateTimelineProject } from '../../services/apiImageVideo.js';
import toast from '../ui/Toast';

/**
 * Copies a timeline and opens the copy. `flush` saves the editor's open edits first, so the copy has them; it resolves
 * false when they could not be saved, and nothing is copied.
 */
export default function TimelineDuplicate({ projectId, flush, className, children, ...buttonProps }) {
  const navigate = useNavigate();
  // A ref, so a second click in the same tick cannot make a second copy.
  const runningRef = useRef(false);
  const [busy, setBusy] = useState(false);

  async function duplicate() {
    if (runningRef.current) return;
    runningRef.current = true;
    setBusy(true);
    // A failed save reports itself, and then nothing is copied.
    if (!flush || await flush()) {
      await duplicateTimelineProject(projectId, { silent: true }).then(
        copy => navigate(`/media/timeline/${copy.id}`),
        err => toast.error(`Failed to duplicate: ${err.message}`),
      );
    }
    runningRef.current = false;
    setBusy(false);
  }

  return (
    <button type="button" {...buttonProps} className={className} disabled={busy} onClick={duplicate}>
      {children}
    </button>
  );
}
