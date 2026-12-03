// Public entry of PortOS's owned client router, React Router's API subset without the package (#20676).
//
// The exported names and their behavior follow the subset of React Router
// PortOS uses: no loaders, actions, fetchers, forms, lazy route objects,
// basenames or server rendering. `parity.test.jsx` pins the behaviors pages
// depend on, and `client/src/App.routeRanking.test.jsx` pins how App.jsx's real
// route table ranks.

export { createBrowserRouter, createMemoryRouter } from './router.js';
export { createRoutesFromElements, MemoryRouter, Navigate, Outlet, Route, RouterProvider, Routes } from './components.jsx';
export { Link, NavLink } from './links.jsx';
export { useScrollRestoration } from './useScrollRestoration.js';
export {
  isRouteErrorResponse,
  useBlocker,
  useLocation,
  useMatch,
  useNavigate,
  useNavigationType,
  useParams,
  useRouteError,
  useSearchParams,
} from './hooks.js';
