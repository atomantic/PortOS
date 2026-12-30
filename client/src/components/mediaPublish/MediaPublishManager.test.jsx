import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const xApi = vi.hoisted(() => ({ getXAccounts: vi.fn(), createXDraft: vi.fn(), getVideoHistoryItem: vi.fn() }));
vi.mock('../../services/apiX.js', () => xApi);
vi.mock('../../services/apiImageVideo.js', async importOriginal => ({ ...(await importOriginal()), getVideoHistoryItem: xApi.getVideoHistoryItem }));

const api = vi.hoisted(() => ({
  getMusicVideoFestivalPacket: vi.fn(),
  getMusicVideoFestivalVariants: vi.fn(),
  getMusicVideoPromotionPlan: vi.fn(),
  getMusicVideoOtioPreflight: vi.fn(),
  inspectMusicVideoDcp: vi.fn(),
}));
vi.mock('../../services/apiMusicVideo.js', () => api);
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'api-1', name: 'Example API' }),
}));
// The release-wide cards are covered by their own suites; this one is about the delivery cards.
for (const path of ['PublishKitPanel', 'PublishPostingPanel', 'PublishPlatformsPanel', 'PublishCrossLinksPanel']) {
  vi.doMock(`../musicVideo/publish/${path}.jsx`, () => ({ default: () => null }));
}
vi.mock('../musicVideo/FlyerPanel.jsx', () => ({ default: () => null }));

const { default: PublishStage } = await import('./MediaPublishManager.jsx');

const board = { project: { id: 'mv-publish', renderHistoryId: 'render-a' }, locked: false, publishKit: { dcp: {} }, publishing: null, excerpts: [], goToStage: null };
const renderStage = () => render(<MemoryRouter><PublishStage board={board} /></MemoryRouter>);
const toggle = (name) => screen.getByRole('button', { name });

const FOLDED = ['X campaign planner', 'Export editable cut (OTIO)', 'Cinema DCP', 'Festival packet', 'Festival variants', 'Promotion plan'];

describe('Publish stage delivery cards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    xApi.getXAccounts.mockResolvedValue({ accounts: [{ id: 'account-1', label: 'Example', username: 'example', enabled: true }] });
    xApi.getVideoHistoryItem.mockResolvedValue({ id: 'render-a', filename: 'timeline-final.mp4', fileSizeBytes: 1000 });
    xApi.createXDraft.mockResolvedValue({ id: 'draft-1' });
    api.getMusicVideoFestivalPacket.mockResolvedValue({
      packet: { version: 1, fields: {}, include: [], festivals: [], rights: 'unknown', musicRights: 'unknown', consent: 'unknown' },
      fields: [], festivalFields: [], rightsLabels: {}, suggestions: [], measurements: null, assets: {},
    });
    api.getMusicVideoFestivalVariants.mockResolvedValue({ variants: [], blocker: null, destinations: [] });
    api.getMusicVideoPromotionPlan.mockResolvedValue({ steps: [] });
  });

  it('opens the delivery cards folded on a first visit and makes no request for them', async () => {
    renderStage();
    for (const name of FOLDED) expect(toggle(new RegExp(`^${name.replace(/[()]/g, '\\$&')}`))).toHaveAttribute('aria-expanded', 'false');
    await Promise.resolve();
    expect(xApi.getXAccounts).not.toHaveBeenCalled();
    expect(xApi.getVideoHistoryItem).not.toHaveBeenCalled();
    expect(api.getMusicVideoFestivalPacket).not.toHaveBeenCalled();
    expect(api.getMusicVideoFestivalVariants).not.toHaveBeenCalled();
    expect(api.getMusicVideoPromotionPlan).not.toHaveBeenCalled();
  });

  it('opens the shared campaign planner from the publish manager and saves only an explicit local draft', async () => {
    renderStage();
    fireEvent.click(toggle(/^X campaign planner/));
    await screen.findByRole('option', { name: 'Example (@example)' });
    expect(xApi.createXDraft).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('X account for this draft'), { target: { value: 'account-1' } });
    fireEvent.change(screen.getByLabelText('Release draft text'), { target: { value: 'Example release' } });
    await screen.findByLabelText('Video preview: timeline-final.mp4');
    fireEvent.click(screen.getByRole('button', { name: 'Save to X drafts' }));
    await screen.findByText(/Draft saved locally/);
    expect(xApi.createXDraft.mock.calls[0][0]).toMatchObject({ body: 'Example release', attachments: [{ kind: 'video', ref: 'render-a' }] });
  });

  it('loads a card on its first open only, and a remembered open state wins over the folded default', async () => {
    const view = renderStage();
    fireEvent.click(toggle(/^Festival packet/));
    await waitFor(() => expect(api.getMusicVideoFestivalPacket).toHaveBeenCalledWith('mv-publish', { silent: true }));
    fireEvent.click(toggle(/^Promotion plan/));
    await waitFor(() => expect(api.getMusicVideoPromotionPlan).toHaveBeenCalledWith('mv-publish', { silent: true }));
    fireEvent.click(toggle(/^Festival variants/));
    await waitFor(() => expect(api.getMusicVideoFestivalVariants).toHaveBeenCalledWith('mv-publish', { silent: true }));

    // Folding and reopening a loaded card does not read it again.
    fireEvent.click(toggle(/^Festival packet/));
    fireEvent.click(toggle(/^Festival packet/));
    expect(api.getMusicVideoFestivalPacket).toHaveBeenCalledTimes(1);

    view.unmount();
    api.getMusicVideoFestivalPacket.mockClear();
    renderStage();
    expect(toggle(/^Festival packet/)).toHaveAttribute('aria-expanded', 'true');
    expect(toggle(/^Cinema DCP/)).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => expect(api.getMusicVideoFestivalPacket).toHaveBeenCalledTimes(1));
  });
});
