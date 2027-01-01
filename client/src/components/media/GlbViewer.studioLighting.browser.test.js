// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const chrome = resolveTestChrome();
const isolate = origin => route => {
  const url = new URL(route.request().url());
  return (url.origin === new URL(origin).origin && !url.pathname.startsWith('/api/')) || url.protocol === 'blob:' ? route.continue() : route.abort();
};

describe.skipIf(!chrome)('native GLB studio lighting', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({ name: 'glb-studio-lighting', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--enable-unsafe-swiftshader'] },
      viteConfig: temp => ({
        configFile: false, cacheDir: join(temp, 'vite-cache'),
        root: join(import.meta.dirname, '../../..'),
        resolve: { dedupe: ['three'] },
        optimizeDeps: { entries: ['src/components/media/GlbViewer.jsx'], include: ['react', 'react-dom/client', 'three', 'three/addons/exporters/GLTFExporter.js'] },
        plugins: [react(), {
          name: 'studio-lighting-fixture',
          resolveId(id) { if (id === '/studio-lighting-fixture.jsx') return '\0studio-lighting-fixture.jsx'; },
          load(id) {
            if (id !== '\0studio-lighting-fixture.jsx') return;
            return `
              import React from 'react';
              import {createRoot} from 'react-dom/client';
              import {Bone, Float32BufferAttribute, Mesh, MeshStandardMaterial, Skeleton, SkinnedMesh, SphereGeometry, Uint16BufferAttribute, Scene} from 'three';
              import {GLTFExporter} from 'three/addons/exporters/GLTFExporter.js';
              import GlbViewer from '/src/components/media/GlbViewer.jsx';
              import '/src/index.css';
              const authored = new Scene();
              const scale = Number(new URL(location.href).searchParams.get('scale') || '1');
              const geometry = new SphereGeometry(1, 32, 24);
              const material = new MeshStandardMaterial({color:'#888888', metalness:0, roughness:.8});
              const skinned = new URL(location.href).searchParams.has('skin');
              if (skinned) {
                // A rig exported in different mesh/joint units. Geometry AABB
                // is 2 cm across after mesh transform, while skinning renders
                // a 2 m sphere. This matches valid imported avatar behavior.
                const count = geometry.attributes.position.count;
                geometry.setAttribute('skinIndex',new Uint16BufferAttribute(new Uint16Array(count*4),4));
                const weights = new Float32Array(count*4);
                for(let i=0;i<count;i++)weights[i*4]=1;
                geometry.setAttribute('skinWeight',new Float32BufferAttribute(weights,4));
                const mesh = new SkinnedMesh(geometry, material);
                const bone = new Bone();
                mesh.scale.setScalar(scale*.01);
                authored.add(mesh,bone);
                authored.updateMatrixWorld(true);
                mesh.bind(new Skeleton([bone]));
                bone.scale.setScalar(100);
                authored.updateMatrixWorld(true);
              } else {
                const sphere = new Mesh(geometry, material);
                sphere.scale.setScalar(scale);
                authored.add(sphere);
              }
              const bytes = await new GLTFExporter().parseAsync(authored, {binary:true});
              const modelSrc = URL.createObjectURL(new Blob([bytes], {type:'model/gltf-binary'}));
              const handle = scene => {
                window.fixtureScene = scene;
                if (!scene) return;
                let root = scene;
                while (root.parent) root = root.parent;
                // The software-rendered CI browser still renders genuine
                // shadows, but small shadow maps avoid a megapixel blur for
                // every light on every frame. No light power, placement or
                // material is changed by this fixture.
                root.onBeforeRender = () => root.traverse(object => {
                  if (object.isSpotLight) object.shadow.mapSize.set(256,256);
                });
              };
              window.addIsolatedOutMesh = () => {
                const hidden = new Mesh(new SphereGeometry(3), material);
                hidden.position.x = 100;
                hidden.layers.disableAll();
                window.fixtureScene.add(hidden);
                return hidden.uuid;
              };
              createRoot(document.getElementById('root')).render(React.createElement(GlbViewer, {src:modelSrc, onSceneLoaded:handle}));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/studio-lighting-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/studio-lighting-test', '<style>[data-testid="glb-preview-surface"] { width:320px!important; height:320px!important; min-height:320px!important; max-height:320px!important; }</style><div id="root" style="width:900px;margin:0 auto"></div><script type="module" src="/studio-lighting-fixture.jsx"></script>'));
            });
          },
        }], server: { host: '127.0.0.1', port: 0 },
      }),
      warmup: async (page, origin) => {
        await page.route('**/*', isolate(origin));
        await page.goto(`${origin}studio-lighting-test`);
        await page.waitForFunction(() => Boolean(window.fixtureScene));
      },
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  it.each(['', '?skin=1'])('renders visible directional presets on rigid and scaled skinned geometry (%s)', async query => {
    const page = await fixture.browser.newPage({ viewport: { width: 1024, height: 800 } });
    try {
      await page.route('**/*', isolate(fixture.origin));
      await page.goto(`${fixture.origin}studio-lighting-test${query}`);
      await page.waitForFunction(() => Boolean(window.fixtureScene));
      const sample = (phase, frames = 6) => page.evaluate(async ({label, frames}) => {
        // A bounded wait gives a specific phase diagnostic rather than a bare
        // test timeout when Chromium cannot paint. The fixed surface size
        // avoids camera refitting each time an inspector opens.
        let timer;
        try {
          await Promise.race([
            (async () => { for (let i=0;i<frames;i++) await new Promise(resolve => requestAnimationFrame(resolve)); })(),
            new Promise((_, reject) => { timer=setTimeout(() => reject(new Error('No rendered frames for '+label)), 12000); }),
          ]);
        } finally { clearTimeout(timer); }
        const source = document.querySelector('[data-testid="glb-preview-surface"] canvas');
        const canvas = document.createElement('canvas'); canvas.width = 100; canvas.height = 100;
        const ctx = canvas.getContext('2d'); ctx.drawImage(source, 0, 0, 100, 100);
        const region = (x, y, w, h) => {
          const pixels = ctx.getImageData(x,y,w,h).data;
          let total = 0;
          for (let i=0;i<pixels.length;i+=4) total += pixels[i]*.2126+pixels[i+1]*.7152+pixels[i+2]*.0722;
          return total/(w*h);
        };
        return { left:region(32,38,12,24), right:region(56,38,12,24), top:region(44,30,12,17), center:region(44,44,12,12) };
      }, {label:phase, frames});
      const preview = await sample('neutral preview', 20);
      if (query) await page.evaluate(() => {
        window.fixtureScene.traverse(object => {
          if (object.isSkinnedMesh) window.existingBox = { mesh: object, original: object.boundingBox, values: object.boundingBox.clone() };
        });
      });
      await page.getByRole('button',{name:'Studio lighting', exact:true}).click();
      await page.getByTestId('studio-lighting-panel').waitFor();
      const studio = await sample('Studio default');
      await page.getByRole('button',{name:/^Presets/i}).click();
      await page.getByRole('button',{name:'Rembrandt',exact:true}).click();
      const rembrandt = await sample('Rembrandt');
      await page.getByRole('button',{name:'High key',exact:true}).click();
      const high = await sample('High key');
      expect(studio.center).toBeGreaterThan(preview.center * 0.65);
      expect(rembrandt.left).toBeGreaterThan(rembrandt.right + 10);
      expect(high.center).toBeGreaterThan(rembrandt.center + 20);
      if (query) {
        const before = await page.evaluate(() => {
          let root = window.fixtureScene;
          while (root.parent) root = root.parent;
          const light = root.children.find(child => child.isSpotLight);
          return light.position.distanceTo(light.target.position);
        });
        expect(before).toBeGreaterThan(2);
        const hidden = await page.evaluate(() => window.addIsolatedOutMesh());
        await sample('isolated mesh', 16);
        expect(await page.evaluate(() => {
          let root = window.fixtureScene;
          while (root.parent) root = root.parent;
          const light = root.children.find(child => child.isSpotLight);
          return light.position.distanceTo(light.target.position);
        })).toBeCloseTo(before, 4);
        await page.evaluate(uuid => {
          const mesh = window.fixtureScene.getObjectByProperty('uuid', uuid);
          mesh.removeFromParent();
          mesh.geometry.dispose();
        }, hidden);
        // Simulate an actual posed/imported rig changing size through its
        // bound joint, without changing raw geometry or mesh transform.
        await page.evaluate(() => {
          window.fixtureScene.traverse(object => {
            if (object.isBone) {
              object.scale.multiplyScalar(.5);
              object.position.y += .5;
            }
          });
        });
        await page.waitForFunction(initial => {
          let root = window.fixtureScene;
          while (root.parent) root = root.parent;
          const light = root.children.find(child => child.isSpotLight);
          const ratio = light.position.distanceTo(light.target.position) / initial;
          return ratio > .49 && ratio < .51 && Math.abs(light.target.position.y - .5) < .01;
        }, before);
      }
      await page.getByRole('button',{name:'Studio lighting',exact:true}).click();
      await page.getByTestId('studio-lighting-panel').waitFor({state:'hidden'});
      expect(await page.evaluate(() => {
        let root = window.fixtureScene;
        while (root.parent) root = root.parent;
        return root.children.filter(child => child.isDirectionalLight).length;
      })).toBe(2);
      if (query) {
        expect(await page.evaluate(() => {
          const { mesh, original, values } = window.existingBox;
          return mesh.boundingBox === original && mesh.boundingBox.equals(values);
        })).toBe(true);
        // Returning the rig to its original pose after leaving Studio must
        // still display normally, without a stale lighting-owned mesh AABB.
        await page.evaluate(() => {
          window.fixtureScene.traverse(object => {
            if (object.isBone) {
              object.scale.multiplyScalar(2);
              object.position.y -= .5;
            }
          });
        });
        expect((await sample('restored neutral preview', 20)).center).toBeGreaterThan(preview.center * .8);
      }
    } finally { await page.close(); }
  }, 60_000);

  it('fits the canvas and every lighting control on one desktop screen', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.route('**/*', isolate(fixture.origin));
      await page.goto(`${fixture.origin}studio-lighting-test`);
      await page.waitForFunction(() => Boolean(window.fixtureScene));
      // Use the viewer's own canvas size, at the narrowest width that docks the panel.
      await page.evaluate(() => {
        document.querySelector('style').remove();
        document.getElementById('root').style.width = '680px';
      });
      await page.getByRole('button', { name: 'Studio lighting', exact: true }).click();
      await page.getByTestId('studio-light-editor').waitFor();
      const layout = await page.evaluate(() => {
        const box = (id) => document.querySelector(`[data-testid="${id}"]`).getBoundingClientRect();
        const scroll = document.querySelector('[data-testid="glb-studio-scroll"]');
        return {
          canvas: box('glb-preview-surface').toJSON(),
          panel: scroll.getBoundingClientRect().toJSON(),
          viewer: document.getElementById('root').getBoundingClientRect().height,
          hiddenWidth: scroll.scrollWidth - scroll.clientWidth,
          editorRight: box('studio-light-editor').right,
        };
      });
      expect(layout.panel.left).toBeGreaterThanOrEqual(layout.canvas.right);
      expect(layout.hiddenWidth).toBe(0);
      expect(layout.editorRight).toBeLessThanOrEqual(layout.panel.right);
      expect(layout.viewer).toBeLessThanOrEqual(800);
      expect(layout.canvas.height).toBeGreaterThan(400);
    } finally { await page.close(); }
  }, 30_000);
});
