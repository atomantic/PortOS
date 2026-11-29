// `<Link>` and `<NavLink>`: anchors with real hrefs whose plain left-clicks navigate in-app.
//
// A modified click (Cmd/Ctrl/Shift/Alt), a non-primary button, a `target`
// other than `_self` or a `download` anchor is left to the browser. A link to
// the location already on screen replaces rather than pushes, so re-clicking
// the current page does not grow Back history. An absolute URL on another
// origin renders as a plain anchor.

import { createPath, isAbsoluteUrl } from './history.js';
import { useLocation, useNavigate, useResolvedPath, useRouterContext } from './hooks.js';

function shouldProcessLinkClick(event, target) {
  const element = event.currentTarget;
  return event.button === 0
    && (!target || target === '_self')
    && !(event.metaKey || event.altKey || event.ctrlKey || event.shiftKey)
    && !((element?.localName === 'a' || element?.localName === 'area') && element.hasAttribute('href') && element.hasAttribute('download'));
}

// A same-origin absolute URL becomes an in-app path; any other one stays external.
function parseTo(to) {
  if (typeof to !== 'string' || !isAbsoluteUrl(to)) return { absoluteURL: undefined, isExternal: false, to };
  try {
    const currentUrl = new URL(window.location.href);
    const targetUrl = to.startsWith('//') ? new URL(currentUrl.protocol + to.replace(/\\/g, '/')) : new URL(to);
    if (targetUrl.origin === currentUrl.origin) return { absoluteURL: to, isExternal: false, to: targetUrl.pathname + targetUrl.search + targetUrl.hash };
  } catch {
    // An unparseable URL still renders; the browser decides what clicking it does.
  }
  return { absoluteURL: to, isExternal: true, to };
}

/** An in-app link: `to` (path or `{ pathname, search, hash }`), `replace`, `state`, `target`, plus any anchor props. */
export function Link({ onClick, replace: replaceProp, state, target, to: toProp, ref, children, ...rest }) {
  const parsed = parseTo(toProp);
  const { to } = parsed;
  const { router } = useRouterContext('<Link>');
  const location = useLocation();
  const path = useResolvedPath(to);
  const navigate = useNavigate();
  const handleClick = (event) => {
    onClick?.(event);
    if (event.defaultPrevented || !shouldProcessLinkClick(event, target)) return;
    event.preventDefault();
    const replace = replaceProp !== undefined ? replaceProp : createPath(location) === createPath(path);
    navigate(to, { replace, state });
  };
  return (
    <a
      {...rest}
      href={parsed.absoluteURL || router.createHref(path)}
      onClick={parsed.isExternal ? onClick : handleClick}
      ref={ref}
      target={target}
    >
      {children}
    </a>
  );
}

/**
 * A `<Link>` that knows whether it points at the current location. It adds an
 * `active` class and `aria-current="page"` when active; `className`, `style`
 * and `children` may be functions of `{ isActive, isPending, isTransitioning }`.
 * `end` limits it to an exact match rather than the path and its descendants.
 */
export function NavLink({ 'aria-current': ariaCurrentProp = 'page', className: classNameProp = '', end = false, style: styleProp, to, children, ...rest }) {
  const { router } = useRouterContext('<NavLink>');
  const location = useLocation();
  const path = useResolvedPath(to);
  const toPathname = router.encodeLocation(path).pathname.toLowerCase();
  const locationPathname = location.pathname.toLowerCase();
  const endSlashPosition = toPathname !== '/' && toPathname.endsWith('/') ? toPathname.length - 1 : toPathname.length;
  const isActive = locationPathname === toPathname
    || (!end && locationPathname.startsWith(toPathname) && locationPathname.charAt(endSlashPosition) === '/');
  // There are no loaders or view transitions, so a navigation is never pending.
  const renderProps = { isActive, isPending: false, isTransitioning: false };
  const className = typeof classNameProp === 'function'
    ? classNameProp(renderProps)
    : [classNameProp, isActive ? 'active' : null].filter(Boolean).join(' ');
  return (
    <Link
      {...rest}
      aria-current={isActive ? ariaCurrentProp : undefined}
      className={className}
      style={typeof styleProp === 'function' ? styleProp(renderProps) : styleProp}
      to={to}
    >
      {typeof children === 'function' ? children(renderProps) : children}
    </Link>
  );
}
