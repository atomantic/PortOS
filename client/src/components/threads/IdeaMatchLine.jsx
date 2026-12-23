/** IdeaMatchLine — "Looks like this became <project>" with the reason, for an idea whose text matches a project (#25753). One click links it or refuses it, each with Undo. */

import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import QuestionActions from '../brain/QuestionActions';

export default function IdeaMatchLine({ match }) {
  const { ideaId, target, project, reason } = match;
  const [answered, setAnswered] = useState(false);
  if (answered) return null;

  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-port-text-muted">
      <p className="min-w-0">
        Looks like this became <Link to={project.url} className="text-port-accent hover:underline">{project.name}</Link>. {reason}.
      </p>
      <div className="flex gap-2">
        <QuestionActions questionId={`match:${ideaId}:${target}:${project.id}`} answersOnly about={project.name}
          onSettled={() => setAnswered(true)} onUndone={() => setAnswered(false)} />
      </div>
    </div>
  );
}
