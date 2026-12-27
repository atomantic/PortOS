import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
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
});
