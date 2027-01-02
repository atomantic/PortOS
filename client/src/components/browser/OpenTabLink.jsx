import { Link, useLocation } from '../../lib/router/index.js';

function OpenTabAnchor({ path }) {
  const { pathname, search, hash } = useLocation();
  return (
    <Link
      to={path}
      state={{ returnTo: `${pathname}${search}${hash}` }}
      className="inline-flex min-h-11 items-center text-port-accent underline hover:no-underline pointer-fine:sm:min-h-0"
    >
      Open the tab
    </Link>
  );
}

/** Link from a sign-in error to the live PortOS Browser tab that needs the user. Renders nothing when no tab could be opened. */
export default function OpenTabLink({ path }) {
  return path ? <OpenTabAnchor path={path} /> : null;
}
