// React contexts the owned router renders through: router, location, matched route branch and route error.

import { createContext } from 'react';

/** The router itself plus the blocker map from the render that is on screen. */
export const RouterContext = createContext(null);

/** `{ location, navigationType }`; null outside a router. */
export const LocationContext = createContext(null);

/** The route branch rendered so far (`matches`) and the element `<Outlet>` renders (`outlet`). */
export const RouteContext = createContext({ outlet: null, matches: [] });

/** The error a route's error boundary caught, read by `useRouteError()` inside its `errorElement`. */
export const RouteErrorContext = createContext(undefined);
