import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import express from '../../lib/http/index.js';
import { closeLoopbackServer, startLoopbackServer } from '../../lib/testHelper.js';
import { createInstanceAppIconRoutes } from './instanceAppIcons.js';

describe('per-instance app icons', () => {
  it('serves the new choice immediately and keeps the installed PWA identity stable', async () => {
    let instanceAppIcon;
    const app = express();
    app.use('/instance-icon', createInstanceAppIconRoutes(async () => ({ instanceAppIcon })));
    const server = await startLoopbackServer(app);
    const get = (name) => fetch(`http://127.0.0.1:${server.address().port}/instance-icon/${name}`);
    const readIcon = async (file, asset) => {
      const result = await get(file);
      expect(result.status).toBe(200);
      expect(result.headers.get('content-type')).toBe('image/png');
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(Buffer.from(await result.arrayBuffer())).toEqual(
        await readFile(new URL(`../../../client/public/${asset}`, import.meta.url)),
      );
    };
    try {
      const classic = await (await get('manifest.json')).json();
      expect(classic.icons.map(({ src }) => src)).toEqual(['/icon-192.png', '/icon-512.png', '/icon-512.png']);
      for (const id of ['amber', 'jade', 'violet']) {
        instanceAppIcon = id;
        const response = await get('manifest.json');
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('content-type')).toContain('application/manifest+json');
        expect(await response.json()).toEqual({
          ...classic,
          icons: classic.icons.map(icon => ({ ...icon, src: `/app-icons/${id}${icon.src}` })),
        });
        await readIcon('favicon.png', `app-icons/${id}/favicon.png`);
        await readIcon('apple-touch-icon.png', `app-icons/${id}/apple-touch-icon.png`);
      }

      instanceAppIcon = '../../settings.json';
      await readIcon('apple-touch-icon.png', 'apple-touch-icon.png');
      expect((await get('settings.json')).status).toBe(404);
    } finally {
      await closeLoopbackServer(server);
    }
  });
});
