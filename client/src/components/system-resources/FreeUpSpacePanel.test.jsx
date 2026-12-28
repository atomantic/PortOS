import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({ scanDiskReclaim: vi.fn(), freeDiskReclaimCategory: vi.fn() }));
vi.mock('../../services/apiSystem.js', () => api);

const FreeUpSpacePanel = (await import('./FreeUpSpacePanel.jsx')).default;

const GB = 1024 ** 3;
const uv = { id: 'cache:uv', label: 'uv package cache', group: 'safe', estimatedBytes: 3 * GB, busy: false, reason: 'uv downloads again.', consequence: 'Empties the uv package cache folder.' };
const busy = { id: 'data:image-clean-tmp', label: 'Image Cleaner Scratch', group: 'safe', estimatedBytes: GB, busy: true, busyReason: 'A render is running.', reason: 'Scratch.', consequence: 'Deletes scratch.' };
const catalog = (categories = [uv, busy]) => ({
  generatedAt: '2026-01-01T00:00:00.000Z',
  volume: null,
  categories,
  safeBytes: 3 * GB,
  unavailable: [],
  explanations: [{ id: 'macos-purgeable', label: 'macOS purgeable space', estimatedBytes: 35 * GB, explanation: 'macOS releases this itself.', links: [{ label: 'Storage', to: '/system-resources/storage' }] }],
});

beforeEach(() => {
  vi.clearAllMocks();
  api.scanDiskReclaim.mockResolvedValue(catalog());
});

describe('FreeUpSpacePanel', () => {
  it('confirms one category, naming what is deleted and how much, then shows the bytes freed', async () => {
    const onChanged = vi.fn();
    api.freeDiskReclaimCategory.mockResolvedValue({
      result: { id: uv.id, label: uv.label, status: 'cleared', reason: null, freedBytes: 2.5 * GB },
      catalog: catalog([busy]),
    });
    render(<MemoryRouter><FreeUpSpacePanel autoScan onChanged={onChanged} /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: 'Free up uv package cache' }));
    expect(api.freeDiskReclaimCategory).not.toHaveBeenCalled();
    expect(screen.getByText(/Empties the uv package cache folder\. About 3/)).toBeInTheDocument();
    const question = screen.getByRole('group', { name: 'Confirm freeing uv package cache' });
    await userEvent.click(within(question).getByRole('button', { name: 'Free' }));
    await waitFor(() => expect(api.freeDiskReclaimCategory).toHaveBeenCalledExactlyOnceWith('cache:uv', { silent: true }));
    expect(await screen.findByText(/Cleared uv package cache\. Freed 2\.5/)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('uv package cache')).not.toBeInTheDocument();
  });

  it('shows why a category in use has no button, and explains macOS-managed space', async () => {
    render(<MemoryRouter><FreeUpSpacePanel autoScan /></MemoryRouter>);
    expect(await screen.findByText('A render is running.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Free up Image Cleaner Scratch' })).not.toBeInTheDocument();
    expect(screen.getByText('macOS releases this itself.')).toBeInTheDocument();
  });

  it('shows a skipped result with its reason', async () => {
    api.freeDiskReclaimCategory.mockResolvedValue({
      result: { id: uv.id, label: uv.label, status: 'skipped', reason: 'Its tool may be running.', freedBytes: 0 },
      catalog: catalog(),
    });
    render(<MemoryRouter><FreeUpSpacePanel autoScan /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: 'Free up uv package cache' }));
    await userEvent.click(screen.getByRole('button', { name: 'Free' }));
    expect(await screen.findByText('uv package cache was not cleared: Its tool may be running.')).toBeInTheDocument();
  });

  it('keeps the row progress spinner mounted while freeing and refreshing, locks other controls, and ignores Escape', async () => {
    const pip = { id: 'cache:pip', label: 'pip cache', group: 'safe', estimatedBytes: GB, busy: false, reason: 'pip downloads again.', consequence: 'Empties the pip cache folder.' };
    api.scanDiskReclaim.mockResolvedValue(catalog([uv, pip]));

    let resolveFree;
    api.freeDiskReclaimCategory.mockReturnValue(new Promise((resolve) => { resolveFree = resolve; }));
    let resolveChanged;
    const onChanged = vi.fn(() => new Promise((resolve) => { resolveChanged = resolve; }));

    render(<MemoryRouter><FreeUpSpacePanel autoScan onChanged={onChanged} /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: 'Free up uv package cache' }));
    const question = screen.getByRole('group', { name: 'Confirm freeing uv package cache' });
    await userEvent.click(within(question).getByRole('button', { name: 'Free' }));

    const freeingButton = within(question).getByRole('button', { name: 'Freeing' });
    expect(freeingButton).toBeDisabled();
    expect(freeingButton.querySelector('svg.animate-spin')).not.toBeNull();
    expect(within(question).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Free up pip cache' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Scan again' })).toBeDisabled();

    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('group', { name: 'Confirm freeing uv package cache' })).toBeInTheDocument();
    expect(within(question).getByRole('button', { name: 'Freeing' })).toBeDisabled();

    await act(async () => {
      resolveFree({
        result: { id: uv.id, label: uv.label, status: 'cleared', reason: null, freedBytes: 2.5 * GB },
        catalog: catalog([pip]),
      });
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('group', { name: 'Confirm freeing uv package cache' })).toBeInTheDocument();
    expect(within(question).getByRole('button', { name: 'Freeing' })).toBeDisabled();

    await act(async () => {
      resolveChanged();
    });
    expect(screen.getByText(/Cleared uv package cache\. Freed 2\.5/)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Confirm freeing uv package cache' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Free up pip cache' })).toBeEnabled();
  });

  it('keeps the Freeing spinner mounted through the follow-up scan after a request failure', async () => {
    let resolveRescan;
    api.scanDiskReclaim
      .mockResolvedValueOnce(catalog([uv]))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRescan = resolve; }));
    api.freeDiskReclaimCategory.mockRejectedValue(new Error('disk busy'));

    render(<MemoryRouter><FreeUpSpacePanel autoScan /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: 'Free up uv package cache' }));
    const question = screen.getByRole('group', { name: 'Confirm freeing uv package cache' });
    await userEvent.click(within(question).getByRole('button', { name: 'Free' }));

    expect(await screen.findByText('uv package cache was not cleared: disk busy')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Confirm freeing uv package cache' })).toBeInTheDocument();
    expect(within(question).getByRole('button', { name: 'Freeing' })).toBeDisabled();

    await act(async () => {
      resolveRescan(catalog([uv]));
    });
    expect(screen.queryByRole('group', { name: 'Confirm freeing uv package cache' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Free up uv package cache' })).toBeEnabled();
  });

  it('renders human-readable unavailableSources labels and formats raw unavailable fallback keys', async () => {
    api.scanDiskReclaim.mockResolvedValueOnce({
      ...catalog([]),
      unavailable: ['portos-data', 'partial-downloads'],
      unavailableSources: [
        { id: 'portos-data', label: 'PortOS data' },
        { id: 'partial-downloads', label: 'Partial downloads' },
      ],
    });
    const { unmount } = render(<MemoryRouter><FreeUpSpacePanel autoScan /></MemoryRouter>);
    expect(await screen.findByText('Some categories could not be read: PortOS data, Partial downloads. Scan again to retry.')).toBeInTheDocument();
    expect(screen.queryByText(/portos-data/)).not.toBeInTheDocument();
    expect(screen.queryByText(/partial-downloads/)).not.toBeInTheDocument();
    unmount();

    api.scanDiskReclaim.mockResolvedValueOnce({
      ...catalog([]),
      unavailable: ['partial-downloads'],
    });
    render(<MemoryRouter><FreeUpSpacePanel autoScan /></MemoryRouter>);
    expect(await screen.findByText('Some categories could not be read: Partial downloads. Scan again to retry.')).toBeInTheDocument();
  });

  it('formats unknown-size confirmation prompts without "About Size unknown."', async () => {
    const unknownNull = { ...uv, id: 'cache:unknown-null', label: 'Null size cache', estimatedBytes: null };
    const unknownNaN = { ...uv, id: 'cache:unknown-nan', label: 'NaN size cache', estimatedBytes: Number.NaN };
    api.scanDiskReclaim.mockResolvedValue(catalog([unknownNull, unknownNaN]));

    render(<MemoryRouter><FreeUpSpacePanel autoScan /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: 'Free up Null size cache' }));
    expect(screen.getByText('Empties the uv package cache folder. Size unknown.')).toBeInTheDocument();
    expect(screen.queryByText(/About Size unknown\./)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Free up NaN size cache' }));
    expect(screen.getByText('Empties the uv package cache folder. Size unknown.')).toBeInTheDocument();
    expect(screen.queryByText(/About Size unknown\./)).not.toBeInTheDocument();
  });
});
