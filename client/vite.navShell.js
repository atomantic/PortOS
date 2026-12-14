import { fileURLToPath } from 'node:url';
import { normalizePath } from 'vite';
import { navShellData } from './src/lib/navShellData.js';

const manifestId = normalizePath(fileURLToPath(new URL('../server/lib/navManifest.js', import.meta.url)));
const dataId = normalizePath(fileURLToPath(new URL('./src/lib/navShellData.js', import.meta.url)));

export function projectNavShell() {
  return {
    name: 'portos-nav-shell',
    apply: 'build',
    load(id) {
      if (normalizePath(id) !== dataId) return null;
      // Emit the projection itself so the production shell has no static
      // import of the full manifest. Dev and Vitest derive the same data live.
      return `export const navShellData = ${JSON.stringify(navShellData)};`;
    },
    generateBundle(_options, bundle) {
      const initial = Object.values(bundle).find((output) => output.type === 'chunk' && output.name === 'app-initial');
      const fullManifest = Object.entries(initial?.modules ?? {})
        .some(([id, { renderedLength }]) => renderedLength > 0 && normalizePath(id) === manifestId);
      if (fullManifest) this.error('The app shell must use the lightweight navigation data');
    },
  };
}
