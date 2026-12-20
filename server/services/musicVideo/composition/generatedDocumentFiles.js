/** Packages validated section functions and immutable project vector geometry for seekable Music Video documents. */
import { readFile } from 'node:fs/promises';

const jsonForScript = value => JSON.stringify(value).replace(/</g, '\\u003c');

// The full classic kit and the staged geometry travel with the document. No
// imported page, live project edit, or seek can replace an accepted shape.
export async function generatedDocumentFiles(manifest, marks) {
  const kit = await readFile(new URL('../../htmlComposition/kit/portos-motion.js', import.meta.url), 'utf8');
  const geometry = Object.fromEntries(marks.map(({ id, geometry }) => [id, geometry]));
  const sections = manifest.sections.map(({ id, source }) => `${jsonForScript(id)}: (${source}\n)`).join(',\n');
  const script = `${kit}
(() => {
  function freeze(value) {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
    return value;
  }
  const marks = freeze(${jsonForScript(geometry)});
  const { drawOn, plotter, morph, fillSweep } = globalThis.PortosMotion;
  const functions = {
    ${sections}
  };
  const sections = Object.fromEntries(Object.entries(functions).map(([id, render]) =>
    [id, (ctx, env) => render(ctx, { ...env, marks, drawOn, plotter, morph, fillSweep })]));
  window.PORTOS_MV_GENERATED = { song: ${jsonForScript(manifest.song)}, palette: ${jsonForScript(manifest.palette)}, sections };
})();\n`;
  return [
    { rel: 'generated.js', data: Buffer.from(script) },
    { rel: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
  ];
}
