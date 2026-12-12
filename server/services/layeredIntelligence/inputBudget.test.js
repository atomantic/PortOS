import { expect, it, vi } from 'vitest';
import { checkLayeredIntelligenceInputBudget } from '../autonomousJobs/layeredIntelligenceInputBudget.js';
import { recordRun } from '../autonomousJobs/layeredIntelligenceHooks.js';

vi.mock('../autonomousJobs/layeredIntelligenceHooks.js', () => ({ recordRun: vi.fn(async () => {}) }));
vi.mock('../promptRunner/localBudget.js', async (importOriginal) => ({
  ...await importOriginal(),
  withObservedContextWindowsLazy: async (provider) => provider,
}));

it('checks the complete input against the selected model and records an oversized refusal', async () => {
  const inputs = {
    task: { metadata: { app: 'example-app', liSourceSizes: [{ name: 'GOALS.md', chars: 14000, sentChars: 14000 }] } },
    provider: { id: 'example-cli', type: 'cli', modelContextWindows: { wide: 32768, narrow: 4096 } },
    prompt: 'a'.repeat(14000),
  };

  expect(await checkLayeredIntelligenceInputBudget({ ...inputs, model: 'wide' })).toBeNull();
  expect(recordRun).not.toHaveBeenCalled();

  const reason = await checkLayeredIntelligenceInputBudget({ ...inputs, model: 'narrow' });
  expect(reason).toMatch(/narrow.*GOALS.md \(14000 characters\)/);
  expect(recordRun).toHaveBeenCalledWith('example-app', {
    action: 'refused',
    reason,
    sourceSizes: [{ name: 'GOALS.md', chars: 14000, sentChars: 0 }],
  });
});
