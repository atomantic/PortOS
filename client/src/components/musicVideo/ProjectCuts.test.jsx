import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import ProjectCuts from './ProjectCuts.jsx';

const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn() }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const api = vi.hoisted(() => ({ listMusicVideoCuts: vi.fn(), saveMusicVideoCut: vi.fn(), restoreMusicVideoCut: vi.fn(), deleteMusicVideoCut: vi.fn() }));
vi.mock('../../services/apiMusicVideo.js', () => api);
vi.mock('../../services/socket', () => ({ default: socket }));
vi.mock('../ui/Toast', () => ({ default: toast }));

const cut = (id, label, extra) => ({ id, label, note: null, createdAt: '2026-05-01T10:00:00.000Z', shotCount: 12, durationSec: 95, ...extra });
const first = cut('cut-1', 'First pass', { note: 'Client liked this' });
const labels = () => within(screen.getByRole('list')).getAllByRole('listitem').map((row) => row.querySelector('p').textContent);
const open = async (onRestored = vi.fn()) => {
  render(<ProjectCuts project={{ id: 'mv-1' }} onRestored={onRestored} />);
  await screen.findByText('First pass');
  return onRestored;
};

beforeEach(() => {
  vi.clearAllMocks();
  api.listMusicVideoCuts.mockResolvedValue({ cuts: [first] });
});

describe('ProjectCuts', () => {
  it('lists a cut with its note, shots and length, and saves another', async () => {
    await open();
    expect(screen.getByText('Client liked this')).toBeInTheDocument();
    expect(screen.getByText(/12 shots · 1:35$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save cut' })).toBeDisabled();

    api.saveMusicVideoCut.mockResolvedValue({ cut: cut('cut-2', 'Tighter chorus') });
    fireEvent.change(screen.getByLabelText('Cut name'), { target: { value: ' Tighter chorus ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save cut' }));
    await screen.findByText('Tighter chorus');
    expect(api.saveMusicVideoCut).toHaveBeenCalledWith('mv-1', { label: 'Tighter chorus' }, { silent: true });
    expect(labels()).toEqual(['Tighter chorus', 'First pass']);
    expect(screen.getByLabelText('Cut name')).toHaveValue('');
  });

  it('puts the restored project on the page and lists the edit it replaced', async () => {
    const onRestored = await open();
    const project = { id: 'mv-1', scenes: [] };
    api.restoreMusicVideoCut.mockResolvedValue({ project, before: cut('cut-2', 'Before restoring First pass'), missing: ['image:gone.png'], storyboardSyncStopped: false, analysisError: null });
    fireEvent.click(screen.getByRole('button', { name: 'Restore First pass' }));
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith(project));
    expect(labels()).toEqual(['Before restoring First pass', 'First pass']);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('1 media file it used is gone'));
  });

  it('says why a restore was refused and keeps the typed name', async () => {
    const onRestored = await open();
    fireEvent.change(screen.getByLabelText('Cut name'), { target: { value: 'Draft name' } });
    api.restoreMusicVideoCut.mockRejectedValue(new Error('Stop active production first'));
    fireEvent.click(screen.getByRole('button', { name: 'Restore First pass' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Stop active production first');
    expect(onRestored).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Cut name')).toHaveValue('Draft name');
  });

  it('deletes only after the inline confirmation', async () => {
    await open();
    api.deleteMusicVideoCut.mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole('button', { name: 'Delete cut First pass' }));
    expect(api.deleteMusicVideoCut).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete cut First pass' }));
    expect(await screen.findByText('No cuts saved yet.')).toBeInTheDocument();
    expect(api.deleteMusicVideoCut).toHaveBeenCalledWith('mv-1', 'cut-1', { silent: true });
  });

  it('reads the list again when this project\'s cuts change elsewhere', async () => {
    await open();
    const changed = socket.on.mock.calls.find(([event]) => event === 'music-video:cuts')[1];
    api.listMusicVideoCuts.mockResolvedValue({ cuts: [cut('cut-9', 'From another tab'), first] });
    await act(async () => changed({ projectId: 'mv-other' }));
    expect(api.listMusicVideoCuts).toHaveBeenCalledTimes(1);
    await act(async () => changed({ projectId: 'mv-1' }));
    expect(await screen.findByText('From another tab')).toBeInTheDocument();
  });

  it('does not call a failed read an empty list', async () => {
    api.listMusicVideoCuts.mockRejectedValue(new Error('offline'));
    render(<ProjectCuts project={{ id: 'mv-1' }} onRestored={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the saved cuts');
    expect(screen.queryByText('No cuts saved yet.')).toBeNull();
  });
});
