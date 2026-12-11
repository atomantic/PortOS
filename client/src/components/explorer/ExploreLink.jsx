import { createContext, useContext } from 'react';
import { Link, useInRouterContext } from '../../lib/router/index.js';
import { EXPLORE_KIND_IDS } from '../../../../server/lib/conceptExplorer/conceptExplorer.js';

/** What the images under this provider are (a catalog record's type), so an image never explored before opens as that kind. */
export const ExploreKindContext = createContext(null);

/** The Explorer address that opens `filename` as the picked image, as `kind` when it has no lineage yet. */
export function exploreHref(filename, kind) {
  const path = `/explorer/${encodeURIComponent(filename)}`;
  return EXPLORE_KIND_IDS.includes(kind) ? `${path}?kind=${kind}` : path;
}

export const useExploreHref = (filename) => exploreHref(filename, useContext(ExploreKindContext));

// A link that opens a gallery image in the Explorer. Renders nothing on a
// surface with no router, where it has nowhere to go.
export default function ExploreLink({ filename, children, ...rest }) {
  const href = useExploreHref(filename);
  if (!useInRouterContext() || !filename) return null;
  return <Link to={href} {...rest}>{children}</Link>;
}
