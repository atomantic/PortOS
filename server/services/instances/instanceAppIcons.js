import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Router } from '../../lib/http/index.js';
import { instanceAppIconAsset } from '../../lib/http/instanceAppIcons.js';
import { getSettings } from '../settings.js';

const PUBLIC_DIR = join(import.meta.dirname, '../../../client/public');

// Home Screen installers and the sign-in page must be able to read the icon without
// a session. The router exposes only bundled assets, never the settings document.
export function createInstanceAppIconRoutes(readSettings = getSettings) {
  const router = Router();
  for (const file of ['favicon.png', 'apple-touch-icon.png']) {
    router.get(`/${file}`, async (_req, res) => {
      const { instanceAppIcon } = await readSettings();
      res.set('Cache-Control', 'no-store').sendFile(instanceAppIconAsset(instanceAppIcon, file).slice(1), { root: PUBLIC_DIR });
    });
  }
  router.get('/manifest.json', async (_req, res) => {
    const [{ instanceAppIcon }, rawManifest] = await Promise.all([
      readSettings(), readFile(join(PUBLIC_DIR, 'manifest.json'), 'utf8'),
    ]);
    const manifest = JSON.parse(rawManifest);
    const icons = manifest.icons.map((icon) => ({
      ...icon,
      src: instanceAppIconAsset(instanceAppIcon, icon.src.slice(1)),
    }));
    res.set('Cache-Control', 'no-store').type('application/manifest+json').json({ ...manifest, icons });
  });
  return router;
}
