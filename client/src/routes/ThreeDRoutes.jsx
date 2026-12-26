import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const Media3DWorkspace = lazyWithReload(() => import('../pages/Media3DWorkspace'));
const Media3D = lazyWithReload(() => import('../pages/Media3D'));
const ThreejsModels = lazyWithReload(() => import('../pages/ThreejsModels'));
const ThreejsModelDetail = lazyWithReload(() => import('../pages/ThreejsModelDetail'));
const HumanoidAvatarEditor = lazyWithReload(() => import('../pages/HumanoidAvatarEditor'));
const BlenderModelDetail = lazyWithReload(() => import('../pages/BlenderModelDetail'));
const Media3DDetail = lazyWithReload(() => import('../pages/Media3DDetail'));

// Everything under `/3d/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function ThreeDRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route path="/" element={<Media3DWorkspace />}>
          <Route index element={<Media3D />} />
          <Route path="threejs" element={<ThreejsModels />} />
          <Route path="threejs/:id" element={<ThreejsModelDetail />} />
          <Route path="avatars/:avatarId?" element={<HumanoidAvatarEditor />} />
        </Route>
        <Route path="blender/:id/:tab?" element={<BlenderModelDetail />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path=":id" element={<Media3DDetail />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
