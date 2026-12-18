import { Suspense } from 'react';
import { lazyWithReload } from '../lib/lazyWithReload';
import { ShellLoading } from '../components/PageShell';

// A domain route module owns its <main> shells, so it is mounted straight under
// Layout. Its own Suspense keeps Layout (sidebar, header) on screen while the
// chunk loads and shows the loader in a shell-shaped placeholder meanwhile.
export default function lazyDomainRoutes(loader) {
  const DomainRoutes = lazyWithReload(loader);
  return function LazyDomainRoutes() {
    return (
      <Suspense fallback={<ShellLoading />}>
        <DomainRoutes />
      </Suspense>
    );
  };
}
