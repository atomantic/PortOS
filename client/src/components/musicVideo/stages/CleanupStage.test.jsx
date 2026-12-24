import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render as renderPlain, screen, waitFor, within } from '@testing-library/react';
import socket from '../../../services/socket';
import CleanupStage from './CleanupStage.jsx';
import { MemoryRouter } from '../../../lib/router/index.js';
import { cleanupMusicVideoRenders, getMusicVideoRenderCleanup } from '../../../services/apiMusicVideo.js';
import { locator } from '../../../test/locator.js';
import { alertBox, cancelButton } from '../../../test/musicVideoControls.js';

const olderFinalRendersList = locator('Role', 'list', { name: 'Older final renders' });
const removeSupersededRendersButton = locator('Role', 'button', { name: 'Remove superseded renders' });
const supersededSafeToRemoveText = locator('Text', 'Superseded — safe to remove');

vi.mock('../../../services/apiMusicVideo.js', () => ({ getMusicVideoRenderCleanup: vi.fn(), cleanupMusicVideoRenders: vi.fn() }));
vi.mock('../../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
const render = (ui) => renderPlain(ui, { wrapper: MemoryRouter });
const confirmRemoval = () => fireEvent.click(screen.getByRole('button', { name: /^(Remove \d|Recover upscales$)/ }));
const inventory = () => ({ finals: [
  { id: 'old', bytes: 1000, reason: null }, { id: 'held', bytes: 4000, reason: 'Referenced by saved media or production records' },
], segments: { stale: [{ name: 'old-shot.mp4', bytes: 2000 }], unusedLooks: [{ name: 'old-look.mp4', bytes: 3000 }] } });
beforeEach(() => {
  vi.clearAllMocks();
  getMusicVideoRenderCleanup.mockResolvedValue(inventory());
  cleanupMusicVideoRenders.mockResolvedValue({ finals: [inventory().finals[1]], segments: { stale: [], unusedLooks: inventory().segments.unusedLooks } });
});

describe('production cleanup', () => {
  it('links to the stills and clips this video does not use', async () => {
    render(<CleanupStage board={{ project: { id: 'example-project' } }} />);
    await screen.findByText('1 renders · 1000 B');
    expect(screen.getByRole('link', { name: 'Unused stills and clips' })).toHaveAttribute('href', '/media/history?use=unused&project=music-video%3Aexample-project');
  });

  it('explains missing video files and shows the local bytes that remain', async () => {
    getMusicVideoRenderCleanup.mockResolvedValue({
      finals: [
        { id: 'missing', videoStatus: 'missing', bytes: 0, reason: null },
        { id: 'thumbnail-only', videoStatus: 'missing', bytes: 1024, reason: null },
        { id: 'empty', videoStatus: 'present', bytes: 0, reason: null },
      ],
      segments: { stale: [], unusedLooks: [] },
    });
    render(<CleanupStage board={{ project: { id: 'example-project' } }} />);
    expect(await screen.findByText('3 renders · 1 KB on this PortOS server')).toBeInTheDocument();
    expect(screen.getByText('2 video files are not on this PortOS server')).toBeInTheDocument();
    expect(screen.getAllByText('Video file not on this PortOS server')).toHaveLength(2);
    expect(screen.getAllByText('Older final · 0 B')).toHaveLength(1);
  });

  it('removes derived renders while keeping comparisons by default, then offers explicit look purging', async () => {
    render(<CleanupStage board={{ project: { id: 'example-project' } }} />);
    const cleanup = await removeSupersededRendersButton.find();
    const onShot = socket.on.mock.calls.find(([event]) => event === 'music-video:shot-render')[1];
    await act(async () => { onShot({ projectId: 'example-project', state: 'rendering', progress: 0.5 }); });
    expect(getMusicVideoRenderCleanup).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Source takes, stills, and cutting-room content stay in Assets/)).toBeInTheDocument();
    expect(screen.getByText(/Kept: Referenced/)).toBeInTheDocument();
    fireEvent.click(cleanup);
    confirmRemoval();
    await waitFor(() => expect(cleanupMusicVideoRenders).toHaveBeenCalledWith('example-project', { unusedLooks: false }, { silent: true }));
    await waitFor(() => expect(cleanup).toBeDisabled());
    await waitFor(() => expect(supersededSafeToRemoveText.query()).not.toBeInTheDocument());
    expect(olderFinalRendersList.get()).toBeInTheDocument();
    const purge = screen.getByRole('button', { name: 'Remove superseded renders and unused looks' });
    expect(purge).toBeEnabled();
    fireEvent.click(purge);
    confirmRemoval();
    await waitFor(() => expect(cleanupMusicVideoRenders).toHaveBeenLastCalledWith('example-project', { unusedLooks: true }, { silent: true }));
  });

  it('shows a cleanup refusal without clearing the inventory', async () => {
    cleanupMusicVideoRenders.mockRejectedValue(new Error('Wait for shot renders to finish'));
    render(<CleanupStage board={{ project: { id: 'example-project' } }} />);
    fireEvent.click(await removeSupersededRendersButton.find());
    confirmRemoval();
    expect(await alertBox.find()).toHaveTextContent('Wait for shot renders to finish');
    expect(supersededSafeToRemoveText.get()).toBeInTheDocument();
  });

  it('allows recovery when retained upscales are the only pending work', async () => {
    getMusicVideoRenderCleanup.mockResolvedValue({ finals: [{ id: 'upscale', bytes: 4000, pending: true, recoverable: true, reason: 'Upscaled deliverable retained; ready to restore to video history' }], segments: { stale: [], unusedLooks: [] } });
    cleanupMusicVideoRenders.mockResolvedValue({ finals: [], segments: { stale: [], unusedLooks: [] } });
    render(<CleanupStage board={{ project: { id: 'example-project' } }} />);
    const recover = await screen.findByRole('button', { name: 'Recover upscales and remove superseded renders' });
    expect(recover).toBeEnabled();
    expect(screen.getByText(/restore retained upscales \(1\) to video history without removing their files/)).toBeInTheDocument();
    fireEvent.click(recover);
    confirmRemoval();
    await waitFor(() => expect(cleanupMusicVideoRenders).toHaveBeenCalledWith('example-project', { unusedLooks: false }, { silent: true }));
    await waitFor(() => expect(removeSupersededRendersButton.get()).toBeDisabled());
  });

  it('keeps mutation failures visible when cleanup socket events refresh the inventory', async () => {
    let rejectCleanup;
    cleanupMusicVideoRenders.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectCleanup = reject; }));
    render(<CleanupStage board={{ project: { id: 'example-project' } }} />);
    fireEvent.click(await removeSupersededRendersButton.find());
    confirmRemoval();
    const onCleanup = socket.on.mock.calls.find(([event]) => event === 'music-video:render-cleanup')[1];
    await act(async () => { onCleanup({ projectId: 'example-project' }); });
    await act(async () => { rejectCleanup(new Error('Segment removal failed')); });
    expect(alertBox.get()).toHaveTextContent('Segment removal failed');
    await act(async () => { onCleanup({ projectId: 'example-project' }); });
    expect(alertBox.get()).toHaveTextContent('Segment removal failed');
  });

  it('drops a cleanup failure after switching to another project', async () => {
    let rejectCleanup;
    cleanupMusicVideoRenders.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectCleanup = reject; }));
    const { rerender } = render(<CleanupStage board={{ project: { id: 'old-project' } }} />);
    fireEvent.click(await removeSupersededRendersButton.find());
    confirmRemoval();
    rerender(<CleanupStage board={{ project: { id: 'new-project' } }} />);
    await supersededSafeToRemoveText.find();
    await act(async () => { rejectCleanup(new Error('Old project failure')); });
    expect(alertBox.query()).not.toBeInTheDocument();
  });

  it('drops a previous project inventory response after switching projects', async () => {
    let resolveOld;
    getMusicVideoRenderCleanup.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
    const { rerender } = render(<CleanupStage board={{ project: { id: 'old-project' } }} />);
    rerender(<CleanupStage board={{ project: { id: 'new-project' } }} />);
    await supersededSafeToRemoveText.find();
    await act(async () => {
      resolveOld({ finals: [{ id: 'wrong', bytes: 100, reason: 'Old project' }], segments: { stale: [], unusedLooks: [] } });
    });
    expect(supersededSafeToRemoveText.get()).toBeInTheDocument();
    expect(screen.queryByText('Kept: Old project')).not.toBeInTheDocument();
  });

  it('refreshes in place on record updates and keeps the in-flight cleanup reply', async () => {
    let resolveCleanup;
    cleanupMusicVideoRenders.mockReturnValueOnce(new Promise(resolve => { resolveCleanup = resolve; }));
    const board = updatedAt => ({ project: { id: 'example-project', updatedAt } });
    const { rerender } = render(<CleanupStage board={board('1')} />);
    const cleanup = await removeSupersededRendersButton.find();
    const list = olderFinalRendersList.get();
    const subscriptions = socket.on.mock.calls.length;

    rerender(<CleanupStage board={board('2')} />);
    await waitFor(() => expect(getMusicVideoRenderCleanup).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Inspecting render files…')).not.toBeInTheDocument();
    expect(olderFinalRendersList.get()).toBe(list);
    expect(socket.on).toHaveBeenCalledTimes(subscriptions);

    fireEvent.click(cleanup);
    confirmRemoval();
    rerender(<CleanupStage board={board('3')} />);
    expect(getMusicVideoRenderCleanup).toHaveBeenCalledTimes(2);
    getMusicVideoRenderCleanup.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => { resolveCleanup({ finals: [], segments: { stale: [], unusedLooks: [] } }); });
    expect(removeSupersededRendersButton.get()).toBeDisabled();
    expect(getMusicVideoRenderCleanup).toHaveBeenCalledTimes(3);
  });

  it('loads and enables another project while the previous cleanup is still in flight', async () => {
    cleanupMusicVideoRenders.mockReturnValueOnce(new Promise(() => {}));
    const { rerender } = render(<CleanupStage board={{ project: { id: 'old-project' } }} />);
    fireEvent.click(await removeSupersededRendersButton.find());
    confirmRemoval();
    rerender(<CleanupStage board={{ project: { id: 'new-project' } }} />);
    await waitFor(() => expect(removeSupersededRendersButton.get()).toBeEnabled());
  });

  it('removes nothing until the confirm row is accepted, and Cancel backs out', async () => {
    render(<CleanupStage board={{ project: { id: 'example-project' } }} />);
    fireEvent.click(await removeSupersededRendersButton.find());
    expect(cleanupMusicVideoRenders).not.toHaveBeenCalled();
    cancelButton.click();
    expect(screen.queryByRole('button', { name: /^Remove \d/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove superseded renders and unused looks' }));
    expect(screen.getByRole('button', { name: 'Remove 3 files' })).toBeInTheDocument();
    expect(cleanupMusicVideoRenders).not.toHaveBeenCalled();
  });

  it('lists the previous final under its own heading and removes it only through its own confirmed action', async () => {
    getMusicVideoRenderCleanup.mockResolvedValue({ finals: [
      { id: 'prev', previous: true, bytes: 5000, createdAt: '2026-01-02T03:04:05Z', reason: 'Previous final kept so you can switch back to it' },
      { id: 'old', bytes: 1000, reason: null },
    ], segments: { stale: [], unusedLooks: [] } });
    render(<CleanupStage board={{ project: { id: 'example-project' } }} />);
    const section = await screen.findByRole('region', { name: 'Previous final' });
    expect(within(section).getByRole('heading', { name: 'Previous final' })).toBeInTheDocument();
    // The ordinary removal counts only the older final.
    removeSupersededRendersButton.click();
    expect(screen.getByRole('button', { name: 'Remove 1 file' })).toBeInTheDocument();
    cancelButton.click();
    fireEvent.click(screen.getByRole('button', { name: 'Remove previous final' }));
    expect(cleanupMusicVideoRenders).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove 1 file' }));
    await waitFor(() => expect(cleanupMusicVideoRenders).toHaveBeenCalledWith('example-project', { unusedLooks: false, previousFinal: true }, { silent: true }));
  });
});
