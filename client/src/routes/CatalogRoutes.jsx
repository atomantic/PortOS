import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const Catalog = lazyWithReload(() => import('../pages/Catalog'));
const CatalogVoices = lazyWithReload(() => import('../pages/CatalogVoices'));
const CatalogIngest = lazyWithReload(() => import('../pages/CatalogIngest'));
const CatalogIngredient = lazyWithReload(() => import('../pages/CatalogIngredient'));
const CreativeLibrary = lazyWithReload(() => import('../pages/CreativeLibrary'));

// Everything under `/catalog/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function CatalogRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route index element={<Catalog />} />
        <Route path="voices" element={<CatalogVoices />} />
        <Route path="voices/:designId" element={<CatalogVoices />} />
        <Route path="ingest" element={<CatalogIngest />} />
        <Route path=":type/:id" element={<CatalogIngredient />} />
        <Route path="casting" element={<CreativeLibrary key="casting" libraryId="casting" />} />
        <Route path="environments" element={<CreativeLibrary key="environments" libraryId="environments" />} />
        <Route path="objects" element={<CreativeLibrary key="objects" libraryId="objects" />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
