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
      { udid: 'A', state: 'Shutdown', dataPathSize: 300 }, { udid: 'B', state: 'Booted', dataPathSize: 900 },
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
      expect.objectContaining({ id: 'simulators:shutdown', estimatedBytes: 300 }),
      expect.objectContaining({ id: 'simulators:runtime:RT-OLD', estimatedBytes: 8000 }),
    ]);
  });

  it('offers no runtime when Xcode\'s choices cannot be read', async () => {
    delete answers['runtime match list -j'];
    expect((await listSimulatorStorage({ available })).map((item) => item.id)).toEqual(['simulators:shutdown']);
  });

  it('runs no command without simulator data', async () => {
    expect(await listSimulatorStorage({ available: () => false })).toEqual([]);
    expect(runCliBounded).not.toHaveBeenCalled();
  });

  it('deletes shut-down simulators and leaves a running one', async () => {
    expect(await clearSimulatorStorage('simulators:shutdown', { available })).toMatchObject({ status: 'cleared' });
    expect(commands()).toContain('delete A');
  });

  it('refuses a runtime Xcode now uses', async () => {
    expect(await clearSimulatorStorage('simulators:runtime:RT-USED', { available })).toMatchObject({ status: 'skipped' });
    expect(commands().some((command) => command.includes('delete'))).toBe(false);
  });
});
