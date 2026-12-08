import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({
  listCodeAnimationTasks: vi.fn(),
  startCodeAnimationTask: vi.fn(),
  patchSettingsSlice: vi.fn(),
  getSettings: vi.fn(),
}));

vi.mock('../../services/apiCodeAnimation.js', () => ({
  listCodeAnimationTasks: api.listCodeAnimationTasks,
  startCodeAnimationTask: api.startCodeAnimationTask,
}));
vi.mock('../../services/apiSystem.js', () => ({
  patchSettingsSlice: api.patchSettingsSlice,
  getSettings: api.getSettings,
}));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import BenchmarkTaskPanel from './BenchmarkTaskPanel';

const catalog = {
  providerPolicy: 'local-free',
  tasks: [
    { id: 'story-baseline-v3', label: 'The Last Resort: fixed benchmark', summary: 'Locked brief.', acceptsSeed: false, assetMode: 'music' },
    { id: 'story-last-resort-variations-v2', label: 'The Last Resort: variations', summary: 'Each model writes a variation.', acceptsSeed: true, assetMode: 'music' },
  ],
};

describe('BenchmarkTaskPanel', () => {
  it('queues the fixed benchmark on the selected provider and shows the variation seed only for that task', async () => {
    api.listCodeAnimationTasks.mockResolvedValue(catalog);
    api.startCodeAnimationTask.mockResolvedValue({ runs: [{ id: 'run-1' }], task: { label: 'The Last Resort: fixed benchmark' } });
    const user = userEvent.setup();
    render(<BenchmarkTaskPanel providerId="codex" model="gpt-5.6-terra" effort="high" />);
    expect(await screen.findByRole('heading', { name: 'Benchmark task' })).toBeTruthy();
    expect(screen.getByText(/150-second film/i)).toBeTruthy();
    expect(screen.queryByLabelText(/Variation seed/)).toBeNull();
    await user.selectOptions(screen.getByLabelText('Task'), 'story-last-resort-variations-v2');
    expect(screen.getByLabelText(/Variation seed/)).toBeTruthy();
    await user.selectOptions(screen.getByLabelText('Task'), 'story-baseline-v3');
    await user.selectOptions(screen.getByLabelText('This run'), 'allow-paid');
    await user.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(api.startCodeAnimationTask).toHaveBeenCalledWith({
      taskId: 'story-baseline-v3',
      routes: [{ providerId: 'codex', model: 'gpt-5.6-terra', effort: 'high' }],
      providerPolicy: 'allow-paid',
    }, { silent: true });
  });
});
