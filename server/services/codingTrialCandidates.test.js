import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';

const providers = vi.hoisted(() => ({ list: [] }));
vi.mock('./provider/providers.js', () => ({
  listProviders: async () => providers.list,
  listSelectableProviders: async () => providers.list,
}));

import { listCodingTrialCandidates } from './codingTrialCandidates.js';

const reference = JSON.parse(readFileSync(new URL('../../data.reference/providers.json', import.meta.url), 'utf8')).providers;

it('offers each reviewed Splash model the shipped TUI preset lists as its own coding-trial candidate', async () => {
  providers.list = [{ ...reference['opencode-splash-tui'], enabled: true }];
  const splash = (await listCodingTrialCandidates()).filter(({ runtime }) => runtime === 'splash');
  expect(splash.map(({ id, model }) => [id, model])).toEqual([
    ['splash', 'inkling2-mini'],
    ['splash-qwen4', 'qwen4-35b-a3b'],
    ['splash-muse-glimmer-1.5', 'muse-glimmer-1.5-30b'],
  ]);
});

it('drops the pinned Splash model when a curated catalog does not list it', async () => {
  providers.list = [{ ...reference['opencode-splash-tui'], enabled: true, models: ['inkling2-mini'] }];
  const splash = (await listCodingTrialCandidates()).filter(({ runtime }) => runtime === 'splash');
  expect(splash.map(({ id }) => id)).toEqual(['splash']);
});

it('offers Muse Glimmer 1.5 alongside the default Ollama coding model only when selectable', async () => {
  const provider = {
    ...reference['opencode-ollama-tui'], enabled: true,
    defaultModel: 'qwen4:35b-a3b', models: ['qwen4:35b-a3b', 'muse-glimmer-1.5:30b'],
  };
  providers.list = [provider];
  const ollama = () => listCodingTrialCandidates().then(candidates =>
    candidates.filter(({ runtime }) => runtime === 'ollama').map(({ id, model }) => [id, model]));
  expect(await ollama()).toEqual([
    ['ollama', 'qwen4:35b-a3b'],
    ['ollama-muse-glimmer-1.5', 'muse-glimmer-1.5:30b'],
  ]);
  providers.list = [{ ...provider, models: ['qwen4:35b-a3b'] }];
  expect(await ollama()).toEqual([['ollama', 'qwen4:35b-a3b']]);
});
