import { beforeEach, describe, expect, it, vi } from 'vitest';

const addDatedUsage = vi.fn(async () => {});
const listProviders = vi.fn(async () => []);
vi.mock('./usage.js', () => ({ addDatedUsage }));
vi.mock('../provider/providers.js', () => ({ listProviders }));
const getUserTimezone = vi.hoisted(() => vi.fn(async () => 'UTC'));
vi.mock('../settings.js', async (importOriginal) => ({ ...(await importOriginal()), getSettings: vi.fn(async () => ({ timezone: await getUserTimezone() })) }));

const { createMediaUsageRecorder } = await import('./mediaUsageLedger.js');

const FAMILIES = [
  { family: 'agy', fallbackProviderId: 'antigravity-cli', label: 'Antigravity', imageModel: 'agy-image' },
  { family: 'grok', fallbackProviderId: 'grok', label: 'Grok', imageModel: 'grok-image' },
];

describe('createMediaUsageRecorder', () => {
  beforeEach(() => { addDatedUsage.mockClear(); listProviders.mockResolvedValue([]); });

  it.each(FAMILIES)('writes the same record shape for $family with its own fallback provider and model', async (opts) => {
    const { recordImageUsage } = createMediaUsageRecorder(opts);
    await recordImageUsage({ jobId: 'j1', createdAt: '2026-10-02T12:00:00.000Z', inputImages: 2 });
    expect(addDatedUsage).toHaveBeenCalledWith('2026-10-02', {
      providerId: opts.fallbackProviderId,
      model: opts.imageModel,
      messages: 0,
      images: 1,
      inputImages: 2,
      source: 'measured',
    }, { repairId: 'gallery:j1', flush: true });
  });

  it.each([['Australia/Sydney', '2026-10-03'], ['America/Los_Angeles', '2026-10-02']])('files an image under the local day in %s', async (timezone, day) => {
    getUserTimezone.mockResolvedValueOnce(timezone);
    await createMediaUsageRecorder(FAMILIES[0]).recordImageUsage({ jobId: 'j2', createdAt: '2026-10-02T20:00:00.000Z' });
    expect(addDatedUsage.mock.calls[0][0]).toBe(day);
  });

  it.each(FAMILIES)('prefers the $family CLI, then TUI, ignoring other families', (opts) => {
    const { providerIdFromList } = createMediaUsageRecorder(opts);
    const mine = opts.family === 'agy' ? 'agy' : 'grok';
    const other = opts.family === 'agy' ? 'grok' : 'agy';
    const tui = { id: 'mine-tui', command: mine, type: 'tui' };
    const cli = { id: 'mine-cli', command: mine, type: 'cli' };
    const foreign = { id: 'foreign', command: other, type: 'cli' };
    expect(providerIdFromList([foreign, tui, cli])).toBe('mine-cli');
    expect(providerIdFromList([foreign, tui])).toBe('mine-tui');
    expect(providerIdFromList([foreign])).toBe(opts.fallbackProviderId);
  });

  it('skips a record with no job id', async () => {
    await createMediaUsageRecorder(FAMILIES[0]).recordImageUsage({});
    expect(addDatedUsage).not.toHaveBeenCalled();
  });
});
