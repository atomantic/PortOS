import { Link } from '../../lib/router/index.js';
import { worldProjectPath } from '../../lib/worldBuilder.js';

/** Why a run has nobody to do it, beside its button, with the way to choose an AI. */
export default function RoleProblem({ projectId, reason }) {
  if (!reason) return null;
  return (
    <p role="status" className="text-xs text-port-warning">
      {reason}{' '}
      <Link to={worldProjectPath(projectId, 'overview')} className="text-port-accent hover:underline">Choose an AI</Link>
    </p>
  );
}
