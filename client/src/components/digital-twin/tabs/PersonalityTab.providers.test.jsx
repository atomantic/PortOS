import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';

const api = vi.hoisted(() => ({
  getProviders: vi.fn(),
  getModelPersonalityHistory: vi.fn(),
  getModelPersonalitySettings: vi.fn(),
  runModelPersonalityTest: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: api.getProviders }));
vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getModelPersonalityHistory: api.getModelPersonalityHistory,
  getModelPersonalitySettings: api.getModelPersonalitySettings,
  runModelPersonalityTest: api.runModelPersonalityTest,
}));
vi.mock('../../ui/Toast');
vi.mock('../../../hooks/useChartColors.js', () => ({ default: () => ({}) }));

import PersonalityTab from './PersonalityTab.jsx';

beforeEach(() => {
  vi.clearAllMocks();
  api.getModelPersonalityHistory.mockResolvedValue([]);
  api.getModelPersonalitySettings.mockResolvedValue({ historyCap: 200, defaultIncludeAlignment: true });
});

describe('PersonalityTab provider list (#12783)', () => {
  it('shows a retryable error, not "No enabled AI providers", when the provider read fails', async () => {
    const user = userEvent.setup();
    api.getProviders
      .mockRejectedValueOnce(new Error('providers offline'))
      .mockResolvedValueOnce({ providers: [{ id: 'p1', name: 'Example Provider', enabled: true, models: ['alpha'], defaultModel: 'alpha' }] });
    render(<MemoryRouter><PersonalityTab /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load AI providers — providers offline');
    expect(screen.queryByText(/No enabled AI providers/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'alpha' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the "No enabled AI providers" copy for a genuinely empty list', async () => {
    api.getProviders.mockResolvedValue({ providers: [] });
    render(<MemoryRouter><PersonalityTab /></MemoryRouter>);

    expect(await screen.findByText(/No enabled AI providers/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('reports model chip selection through aria-pressed inside a provider-labelled group (#22888)', async () => {
    const user = userEvent.setup();
    api.getProviders.mockResolvedValue({ providers: [{ id: 'p1', name: 'Example Provider', enabled: true, models: ['alpha', 'beta'], defaultModel: 'alpha' }] });
    render(<MemoryRouter><PersonalityTab /></MemoryRouter>);

    const group = await screen.findByRole('group', { name: 'Example Provider' });
    const alpha = within(group).getByRole('button', { name: 'alpha' });
    const beta = within(group).getByRole('button', { name: 'beta' });
    expect(alpha).toHaveAttribute('type', 'button');
    const before = alpha.getAttribute('aria-pressed');
    expect(['true', 'false']).toContain(before);

    await user.click(beta);
    expect(beta).toHaveAttribute('aria-pressed', 'true');
    beta.focus();
    await user.keyboard('{Enter}');
    expect(beta).toHaveAttribute('aria-pressed', 'false');
    expect(alpha).toHaveAttribute('aria-pressed', before);
  });
});

it('announces each model as it starts, and how many of them finished', async () => {
  api.getProviders.mockResolvedValue({ providers: [{ id: 'p1', name: 'Example Provider', enabled: true, models: ['alpha', 'beta'] }] });
  let answer;
  api.runModelPersonalityTest
    .mockRejectedValueOnce(new Error('offline'))
    .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  const user = userEvent.setup();
  render(<MemoryRouter><PersonalityTab /></MemoryRouter>);
  await user.click(await screen.findByRole('button', { name: 'alpha' }));
  await user.click(screen.getByRole('button', { name: 'beta' }));
  await user.click(screen.getByRole('button', { name: 'Run Personality Test' }));
  expect(await screen.findByText('Testing beta, 2 of 2')).toHaveAttribute('role', 'status');
  answer({ runId: 'r1', providerId: 'p1', model: 'beta', timestamp: '2026-01-01T00:00:00.000Z', traits: {} });
  expect(await screen.findByText('Personality test finished: 1 of 2 models')).toHaveAttribute('role', 'status');
});
