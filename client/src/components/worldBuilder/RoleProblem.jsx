import { Link } from '../../lib/router/index.js';
import { worldProjectPath } from '../../lib/worldBuilder.js';

/** Why a run cannot start for its agent, beside its button, with the way to the roles. */
export default function RoleProblem({ projectId, reason }) {
  if (!reason) return null;
  return (
    <p role="status" className="text-xs text-port-warning">
      {reason}{' '}
      <Link to={worldProjectPath(projectId, 'runs')} className="text-port-accent hover:underline">Choose roles</Link>
    </p>
  );
}
