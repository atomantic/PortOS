import { Link } from '../../lib/router/index.js';

/** Link from a sign-in error to the live PortOS Browser tab that needs the user. Renders nothing when no tab could be opened. */
export default function OpenTabLink({ path }) {
  if (!path) return null;
  return (
    <Link to={path} className="inline-flex min-h-11 items-center text-port-accent underline hover:no-underline pointer-fine:sm:min-h-0">
      Open the tab
    </Link>
  );
}
