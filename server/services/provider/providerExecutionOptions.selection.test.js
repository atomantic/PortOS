import { expect, it, vi } from 'vitest';
import { createProvider, getProviderById } from './providers.js';
import { createExecutionOptionSelection } from './providerExecutionOptions.js';

vi.mock('./providers.js', () => ({ createProvider: vi.fn(), getProviderById: vi.fn() }));
vi.mock('../../lib/provider/providerExecutionOptions.js', () => ({ prepareExecutionOptions: vi.fn() }));

it('reuses the preset created by an overlapping request for the same selection', async () => {
  const source = { id: 'demo-codex', name: 'Demo Codex' };
  const presets = new Map([[source.id, source]]);
  const entered = Promise.withResolvers();
  const allowCreate = Promise.withResolvers();
  getProviderById.mockImplementation(async (id) => presets.get(id));
  createProvider.mockImplementation(async (preset) => {
    entered.resolve();
    await allowCreate.promise;
    if (presets.has(preset.id)) throw new Error('Preset already exists');
    presets.set(preset.id, preset);
  });

  const select = () => createExecutionOptionSelection(source.id, 'demo-model', { serviceTier: 'fast' });
  const first = select();
  await entered.promise;
  const second = select();
  try {
    await Promise.resolve();
    expect(getProviderById.mock.calls.filter(([id]) => id === source.id)).toHaveLength(1);
  } finally {
    allowCreate.resolve();
    const [original, duplicate] = await Promise.all([first, second]);
    expect(duplicate.id).toBe(original.id);
  }
  expect(createProvider).toHaveBeenCalledTimes(1);
});
