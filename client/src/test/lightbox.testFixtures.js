// The MediaLightbox browser fixture, shared by the two suites that drive it.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '../../vite.react.js';
import { chromium } from 'playwright-core';
import { startBrowserFixture } from './browserFixture.js';

export function startLightboxFixture(chrome) {
  return startBrowserFixture({
    name: 'lightbox-chrome', createServer, chromium,
    launchOptions: { executablePath: chrome, args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] },
    viteConfig: temp => ({
      cacheDir: join(temp, 'vite'),
      // Pre-bundle only what this fixture renders, not the whole app's graph.
      optimizeDeps: { entries: ['src/components/media/MediaLightbox.jsx'], include: ['react', 'react-dom/client'] },
      configFile: false,
      root: fileURLToPath(new URL('../..', import.meta.url)),
      plugins: [react(), {
        name: 'lightbox-browser-fixture',
        resolveId(id) { if (id === '/lightbox-fixture.jsx') return '\0lightbox-fixture.jsx'; },
        load(id) {
          if (id.endsWith('/src/services/socket.js')) return 'export default { on() {}, off() {} };';
          if (id !== '\0lightbox-fixture.jsx') return;
          return `
            import React, { useState } from 'react';
            import { createRoot } from 'react-dom/client';
            import MediaLightbox from '/src/components/media/MediaLightbox.jsx';
            import MediaCard from '/src/components/media/MediaCard.jsx';
            import clip from '/src/test/fixtures/lightbox-controls.webm?url';
            import '/src/index.css';
            import '/src/styles/themes/day.css';
            import { getTheme } from '/src/themes/portosThemes.js';
            const theme = getTheme(new URLSearchParams(location.search).get('theme') || 'classic-midnight');
            for (const [key, value] of Object.entries({ ...theme.colors, ...theme.tokens })) document.documentElement.style.setProperty(key, value);
            document.documentElement.dataset.portTheme = theme.id;
            document.documentElement.dataset.portThemeFamily = theme.family;
            document.documentElement.dataset.portThemeMode = theme.mode;
            const canvas = document.createElement('canvas');
            const portrait = new URLSearchParams(location.search).has('portrait');
            canvas.width = portrait ? 360 : 640; canvas.height = portrait ? 640 : 360;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#547fa2'; ctx.fillRect(0, 0, canvas.width, canvas.height);
            const image = canvas.toDataURL();
            function Fixture() {
              const [item, setItem] = useState(null);
              const [index, setIndex] = useState(0);
              const video = { id: 'synthetic', key: 'video:synthetic', kind: 'video', filename: 'synthetic.webm', downloadUrl: clip, previewUrl: image, prompt: 'Synthetic video' };
              const images = [0, 1].map(i => ({ key: 'image:synthetic-' + i, kind: 'image', downloadUrl: image, filename: 'synthetic-' + i + '.png', previewUrl: image, prompt: 'Synthetic image ' + i, width: 1600, height: 900, model: 'Synthetic model', seed: 123 }));
              const noop = async () => {};
              const showImage = i => { setIndex(i); setItem(images[i]); };
              return React.createElement(React.Fragment, null,
                React.createElement('button', { id: 'opener', onClick: () => setItem(video) }, 'Open video'),
                React.createElement('div', { id: 'cards', className: 'grid grid-cols-2 md:grid-cols-4 gap-4 p-4' }, images.map(image => React.createElement(MediaCard, { key: image.key, item: image, onRemix: noop, onSendToImage: noop, onSendToVideo: noop, onSendTo3d: noop, onAnnotate: noop, onToggleStar: noop, onDelete: noop }))),
                new URLSearchParams(location.search).has('missingPoster') && React.createElement('div', { id: 'fallback-card', style: { width: 250 } },
                  React.createElement(MediaCard, { item: { ...video, previewUrl: '/data/video-thumbnails/unavailable.jpg' }, showCollectionMenu: false, showMoodBoardMenu: false })),
                new URLSearchParams(location.search).has('peerImages') && ['working', 'unavailable'].map(name =>
                  React.createElement('div', { id: name + '-image-card', key: name, style: { width: 250 } },
                    React.createElement(MediaCard, { item: { ...images[0], filename: name + '.png', previewUrl: '/data/images/' + name + '.png', thumbnailUrl: '/data/image-thumbnails/' + name + '.webp' }, showCollectionMenu: false, showMoodBoardMenu: false }))),
                React.createElement('button', { id: 'gallery', onClick: () => showImage(0) }, 'Open image gallery'),
                React.createElement(MediaLightbox, { item, onClose: () => setItem(null),
                  hasPrevious: item?.kind === 'image' && index > 0,
                  hasNext: item?.kind === 'image' && index < 1,
                  onPrevious: () => showImage(index - 1), onNext: () => showImage(index + 1),
                  onPromptChange: noop, onAnnotationChange: noop, annotation: { note: 'Synthetic note' },
                  onRemix: noop, onSendToImage: noop, onSendToVideo: noop, onSendTo3d: noop,
                  onClean: noop, onRegenerate: noop, regenAvailable: true, onRemoveWatermark: noop,
                  onRefine: noop, onPromptFrom: noop, onContinue: noop, onPosterChange: noop })
              );
            }
            createRoot(document.getElementById('root')).render(React.createElement(Fixture));
          `;
        },
        configureServer(vite) {
          vite.middlewares.use('/lightbox-test', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await vite.transformIndexHtml('/lightbox-test',
              '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/lightbox-fixture.jsx"></script>'));
          });
        },
      }],
      server: { host: '127.0.0.1', port: 0 },
    }),
  });
}
