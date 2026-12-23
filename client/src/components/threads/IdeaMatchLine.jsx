/** IdeaMatchLine — "Looks like this became <project>" with the reason, for an idea whose text matches a project (#25753). One click links it or refuses it. */

import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import toast from '../ui/Toast';
import { developIdea } from '../../services/apiBrainThreads.js';
import { refuseIdeaMatch } from '../../services/apiBrainIdeas.js';

const BUTTON = 'port-btn min-h-[44px] px-2 py-1 text-xs pointer-fine:min-h-0';

export default function IdeaMatchLine({ match }) {
  const { ideaId, target, project, reason } = match;
  const [busy, setBusy] = useState(false);
  const [answered, setAnswered] = useState(false);
  if (answered) return null;

  const answer = async (send, message) => {
    if (busy) return;
    setBusy(true);
    const done = await send().catch(() => null);
    setBusy(false);
    if (!done) return;
    setAnswered(true);
    toast.success(message);
  };

  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-port-text-muted">
      <p className="min-w-0">
        Looks like this became <Link to={project.url} className="text-port-accent hover:underline">{project.name}</Link>. {reason}.
      </p>
      <div className="flex gap-2">
        <button type="button" disabled={busy} className={`${BUTTON} port-btn-tint`} aria-label={`Link to ${project.name}`}
          onClick={() => answer(() => developIdea({ kind: 'brain.idea', id: ideaId }, target, { targetId: project.id }), `Linked to ${project.name}`)}>Link</button>
        <button type="button" disabled={busy} className={`${BUTTON} port-btn-secondary`} aria-label={`Not ${project.name}`}
          onClick={() => answer(() => refuseIdeaMatch(ideaId, project.id), 'Got it. That project won’t be suggested for this idea again.')}>Not this</button>
      </div>
    </div>
  );
}
