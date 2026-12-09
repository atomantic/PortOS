import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../services/apiProviders.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'api-1', name: 'Example API' }),
}));
vi.mock('../../../services/apiMusicVideo.js', () => ({
  getMusicVideoPromotionPlan: vi.fn(),
  planMusicVideoPromotion: vi.fn(),
}));

import { getSettings } from '../../../services/apiAppShell.js';
import { getActiveProvider } from '../../../services/apiProviders.js';
import { getMusicVideoPromotionPlan, planMusicVideoPromotion } from '../../../services/apiMusicVideo.js';
import PromotionPlanPanel from './PromotionPlanPanel.jsx';

const renderPanel = () => render(<MemoryRouter><PromotionPlanPanel project={{ id: 'mv-1' }} /></MemoryRouter>);

describe('PromotionPlanPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSettings.mockResolvedValue({});
    getActiveProvider.mockResolvedValue({ id: 'api-1', name: 'Example API' });
  });

  it('plans with no provider in Auto mode and sends the fixed default model when pinned', async () => {
    getMusicVideoPromotionPlan.mockResolvedValue({ steps: [] });
    planMusicVideoPromotion.mockResolvedValue({ created: [{ id: 't1', title: 'Post the opening clip', dueAt: '2026-10-07T16:30:00.000Z' }] });
    const view = renderPanel();
    expect(await screen.findByRole('button', { name: /Default model: Auto/ })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Plan promotion/ })).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Who to reach (optional)'), { target: { value: 'People into AI consciousness' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Plan promotion/ })); });

    expect(planMusicVideoPromotion).toHaveBeenCalledWith('mv-1', { audience: 'People into AI consciousness', days: 7 });
    const link = await screen.findByRole('link', { name: 'Post the opening clip' });
    expect(link).toHaveAttribute('href', '/brain/threads?thread=t1');
    expect(screen.getByRole('button', { name: /Plan again/ })).toBeTruthy();
    view.unmount();

    getSettings.mockResolvedValue({
      defaultModel: { mode: 'fixed', providerId: 'api-1', model: 'promo-model', effort: '' },
    });
    renderPanel();
    expect(await screen.findByRole('button', { name: /Default model: Example API · promo-model/ })).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Plan promotion/ })); });
    expect(planMusicVideoPromotion).toHaveBeenLastCalledWith('mv-1', { providerId: 'api-1', model: 'promo-model', days: 7 });
  });

  it('shows the steps already scheduled for the release', async () => {
    getMusicVideoPromotionPlan.mockResolvedValue({ steps: [{ id: 't9', title: 'Answer replies', dueAt: '2026-10-07T16:30:00.000Z' }] });
    renderPanel();
    expect(await screen.findByRole('link', { name: 'Answer replies' })).toBeTruthy();
    expect(getMusicVideoPromotionPlan).toHaveBeenCalledWith('mv-1', { silent: true });
  });

  it('shows a load error with Retry and blocks re-planning when the saved plan cannot be read', async () => {
    getMusicVideoPromotionPlan.mockRejectedValueOnce(new Error('Plan unavailable'));
    renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the scheduled steps — Plan unavailable');
    expect(screen.getByRole('button', { name: /Plan promotion/ })).toBeDisabled();

    getMusicVideoPromotionPlan.mockResolvedValueOnce({ steps: [{ id: 't9', title: 'Answer replies', dueAt: '2026-10-07T16:30:00.000Z' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Answer replies' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: /Plan again/ })).not.toBeDisabled();
  });

  it('disables planning until the saved plan has loaded, then reveals the Plan again action', async () => {
    let resolvePlan;
    const planPromise = new Promise((resolve) => { resolvePlan = resolve; });
    getMusicVideoPromotionPlan.mockReturnValue(planPromise);

    renderPanel();

    const planButton = screen.getByRole('button', { name: /Plan promotion/ });
    expect(planButton).toBeDisabled();
    fireEvent.click(planButton);
    expect(planMusicVideoPromotion).not.toHaveBeenCalled();

    await act(async () => {
      resolvePlan({ steps: [{ id: 't9', title: 'Answer replies', dueAt: '2026-10-07T16:30:00.000Z' }] });
    });

    expect(await screen.findByRole('link', { name: 'Answer replies' })).toBeTruthy();
    const planAgainButton = screen.getByRole('button', { name: /Plan again/ });
    expect(planAgainButton).not.toBeDisabled();
  });
});
