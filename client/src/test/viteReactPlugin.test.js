// @vitest-environment node
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import react from '../../vite.react.js';
import { CONFIG_SCENARIOS, configContribution, createScratchRoot, injectedScripts, servedRuntime, transformCases } from './viteReactHarness.js';

// What PortOS relies on from its Vite React plugin, observed through real Vite.
// fixtures/viteReactParity.json was recorded from @vitejs/plugin-react 6.3.0
// on Vite 8.4.0 through viteReactHarness.js, before client/vite.react.js
// replaced it. Each transform case stores the code the plugin receives, so a
// Vite upgrade that changes oxc's JSX output leaves the expectations valid.
const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const parity = readJson('./fixtures/viteReactParity.json');

// The one deliberate difference: the missing-preamble error names the owned module.
const ownedFooter = (output) => output?.replaceAll(
  "@vitejs/plugin-react can't detect preamble.",
  "client/vite.react.js can't detect preamble.",
) ?? output;

let scratch;
beforeAll(async () => {
  scratch = await createScratchRoot();
});
afterAll(() => scratch?.dispose());

const casesWithHmr = (hmr) => parity.transforms.filter((testCase) => testCase.hmr === hmr);

describe('Vite React plugin parity', () => {
  it.each(Object.keys(CONFIG_SCENARIOS))('contributes the recorded JSX and refresh options for %s', async (scenario) => {
    expect(await configContribution(react(), scenario, scratch.root)).toEqual(parity.config[scenario]);
  });

  it('appends the recorded Fast Refresh boundary to exactly the modules that get one', async () => {
    const cases = casesWithHmr(true);
    const results = await transformCases(react(), cases, { root: scratch.root });
    expect(results).toEqual(cases.map(({ name, output }) => ({ name, output: ownedFooter(output) })));
  });

  it('leaves modules untouched when the dev server has HMR off', async () => {
    const cases = casesWithHmr(false);
    const results = await transformCases(react(), cases, { root: scratch.root, serverOptions: { hmr: false } });
    expect(results).toEqual(cases.map(({ name, input }) => ({ name, output: input })));
    expect(cases.map(({ output }) => output)).toEqual(cases.map(({ input }) => input));
  });

  it('serves the recorded refresh runtime', async () => {
    expect(await servedRuntime(react(), { root: scratch.root })).toEqual(parity.runtime);
  });

  it('injects the recorded preamble only while HMR is on', async () => {
    expect(await injectedScripts(react(), { root: scratch.root })).toEqual(parity.preamble.serve);
    expect(await injectedScripts(react(), { root: scratch.root, base: '/nested/' })).toEqual(parity.preamble.serveNestedBase);
    expect(await injectedScripts(react(), { root: scratch.root, serverOptions: { hmr: false } })).toEqual(parity.preamble.serveWithoutHmr);
  });

  it('keeps @vitejs/plugin-react out of the client manifest and lockfile', () => {
    const manifest = readJson('../../package.json');
    const lock = readJson('../../package-lock.json');
    const fields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
    expect(fields.filter((field) => manifest[field]?.['@vitejs/plugin-react'])).toEqual([]);
    expect(Object.keys(lock.packages).filter((path) => path.endsWith('node_modules/@vitejs/plugin-react'))).toEqual([]);
  });
});
