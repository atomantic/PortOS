// @vitest-environment node
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import react from '@vitejs/plugin-react';
import { CONFIG_SCENARIOS, configContribution, createScratchRoot, injectedScripts, servedRuntime, transformCases } from './viteReactHarness.js';

// What PortOS relies on from its Vite React plugin, observed through real Vite.
// fixtures/viteReactParity.json was recorded from @vitejs/plugin-react 6.3.0
// on Vite 8.4.0 through viteReactHarness.js. Each transform case stores the
// code the plugin receives, so a Vite upgrade that changes oxc's JSX output
// leaves the expectations valid.
const parity = JSON.parse(readFileSync(new URL('./fixtures/viteReactParity.json', import.meta.url), 'utf8'));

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
    expect(results).toEqual(cases.map(({ name, output }) => ({ name, output })));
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
});
