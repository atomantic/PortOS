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
  ]);
});

it('drops the pinned Splash model when a curated catalog does not list it', async () => {
  providers.list = [{ ...reference['opencode-splash-tui'], enabled: true, models: ['inkling2-mini'] }];
  const splash = (await listCodingTrialCandidates()).filter(({ runtime }) => runtime === 'splash');
  expect(splash.map(({ id }) => id)).toEqual(['splash']);
});
