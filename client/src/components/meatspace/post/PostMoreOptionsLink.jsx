import { Link } from '../../../lib/router/index.js';
import { buildPostLauncherLink } from '../../../lib/returnPath.js';

// Beside a one-tap drill prompt: opens the full launcher instead. `from` names the prompting surface.
export default function PostMoreOptionsLink({ from, returnTo, onClick }) {
  return (
    <Link to={buildPostLauncherLink({ from, returnTo, start: null })} onClick={onClick}
      className="inline-flex min-h-[44px] shrink-0 items-center rounded px-2 text-xs text-port-text-muted hover:text-port-text hover:underline">
      More options
    </Link>
  );
}
