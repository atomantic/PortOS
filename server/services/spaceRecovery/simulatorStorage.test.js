import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/runCliBounded.js', () => ({ runCliBounded: vi.fn() }));
const { runCliBounded } = await import('../../lib/runCliBounded.js');
const { clearSimulatorStorage, listSimulatorStorage } = await import('./simulatorStorage.js');

const available = () => true;
const runtime = (identifier, build, extra = {}) => ({ identifier, build, version: '27.2', deletable: true, state: 'Ready', sizeBytes: 8000, ...extra });
let answers;
const commands = () => runCliBounded.mock.calls.map(([, args]) => args.slice(1).join(' '));

beforeEach(() => {
  answers = {
    'list devices -j': { devices: { 'iOS-27-2': [
      { udid: 'A', name: 'Phone A', state: 'Shutdown', dataPathSize: 300 }, { udid: 'B', name: 'Phone B', state: 'Booted', dataPathSize: 900 },
    ] } },
    'runtime list -j': { one: runtime('RT-USED', '24B1'), two: runtime('RT-OLD', '23D1', { version: '26.3' }) },
    'runtime match list -j': { 'iphoneos27.2': { chosenRuntimeBuild: '24B1' } },
  };
  runCliBounded.mockReset().mockImplementation(async (_cmd, args) => {
    const key = args.slice(1).join(' ');
    if (key.includes('delete')) return { code: 0, stdout: '' };
    return answers[key] ? { code: 0, stdout: JSON.stringify(answers[key]) } : { code: 1, stdout: '' };
  });
});

describe('simulator storage', () => {
  it('offers shut-down simulators and only the runtime Xcode does not use', async () => {
    expect(await listSimulatorStorage({ available })).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^simulators:shutdown:[a-f0-9]{16}$/), estimatedBytes: 300,
        confirmPrompt: 'Delete 1 shut-down simulator and all app data?', reason: expect.stringContaining('Phone A (iOS 27.2)'),
      }),
      expect.objectContaining({ id: 'simulators:runtime:RT-OLD', estimatedBytes: 8000 }),
    ]);
  });

  it('offers no runtime when Xcode\'s choices cannot be read', async () => {
    delete answers['runtime match list -j'];
    expect((await listSimulatorStorage({ available })).map((item) => item.label)).toEqual(['1 shut-down simulator']);
  });

  it('runs no command without simulator data', async () => {
    expect(await listSimulatorStorage({ available: () => false })).toEqual([]);
    expect(runCliBounded).not.toHaveBeenCalled();
  });

  it('deletes only the simulators it offered, not one that shut down later', async () => {
    const [{ id }] = await listSimulatorStorage({ available });
    answers['list devices -j'].devices['iOS-27-2'][1].state = 'Shutdown';
    expect(await clearSimulatorStorage(id, { available })).toMatchObject({ status: 'cleared' });
    expect(commands().filter((command) => command.startsWith('delete'))).toEqual(['delete A']);
  });

  it('leaves an offered simulator that is running again', async () => {
    const [{ id }] = await listSimulatorStorage({ available });
    answers['list devices -j'].devices['iOS-27-2'][0].state = 'Booted';
    expect(await clearSimulatorStorage(id, { available })).toMatchObject({ status: 'skipped' });
    expect(commands().some((command) => command.includes('delete'))).toBe(false);
  });

  it('refuses an offer that a newer scan replaced', async () => {
    const [{ id }] = await listSimulatorStorage({ available });
    answers['list devices -j'].devices['iOS-27-2'][1].state = 'Shutdown';
    await listSimulatorStorage({ available });
    expect(await clearSimulatorStorage(id, { available })).toMatchObject({ status: 'skipped' });
    expect(commands().some((command) => command.includes('delete'))).toBe(false);
  });

  it('refuses a runtime Xcode now uses', async () => {
    expect(await clearSimulatorStorage('simulators:runtime:RT-USED', { available })).toMatchObject({ status: 'skipped' });
    expect(commands().some((command) => command.includes('delete'))).toBe(false);
  });
});
