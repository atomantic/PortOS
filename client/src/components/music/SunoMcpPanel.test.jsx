import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import SunoMcpPanel from './SunoMcpPanel.jsx';

const api = vi.hoisted(() => ({
  getSunoStatus: vi.fn(),
  getSunoCapabilities: vi.fn(),
  generateSunoSong: vi.fn(),
  listSunoLibrary: vi.fn(),
  lookupSunoSong: vi.fn(),
  completeSunoConnection: vi.fn(),
  connectSuno: vi.fn(),
  disconnectSuno: vi.fn(),
}));
vi.mock('../../services/apiSunoMcp.js', () => api);

const source = { id: '23f0b3ef-84a9-4f11-bbf9-5ed0d2ec3667', title: 'Example demo', songUrl: 'https://suno.com/song/23f0b3ef-84a9-4f11-bbf9-5ed0d2ec3667' };
const result = { id: 'ba144294-bf3b-4198-80e6-beb44ef5f863', songUrl: 'https://suno.com/song/ba144294-bf3b-4198-80e6-beb44ef5f863' };
const props = { title: 'Demo', prompt: 'Restrained third verse, room tone and a warm organ', lyrics: 'Draft chorus' };

async function loadTools() {
  fireEvent.click(await screen.findByRole('button', { name: 'Check available tools' }));
  return screen.findByRole('combobox', { name: 'Song operation' });
}

beforeEach(() => {
  vi.resetAllMocks();
  api.getSunoStatus.mockResolvedValue({ connected: true });
  api.getSunoCapabilities.mockResolvedValue({ operations: ['create', 'cover', 'extend', 'list', 'search', 'song'] });
  api.listSunoLibrary.mockResolvedValue({ songs: [source], nextCursor: null });
  api.lookupSunoSong.mockResolvedValue({ ...source, lyrics: 'Original chorus' });
  api.generateSunoSong.mockResolvedValue({ songs: [result] });
});

describe('Suno Music Designer', () => {
  it('does not generate on mount; sends one confirmed song and returns a Suno link, not an audio file', async () => {
    render(<SunoMcpPanel {...props} />);
    await screen.findByRole('button', { name: 'Check available tools' });
    expect(api.getSunoCapabilities).not.toHaveBeenCalled();
    expect(api.generateSunoSong).not.toHaveBeenCalled();
    await loadTools();
    fireEvent.click(screen.getByRole('button', { name: 'Create on Suno (uses credits)' }));
    const link = await screen.findByRole('link', { name: 'Open result 1 on Suno' });
    expect(link).toHaveAttribute('href', result.songUrl);
    expect(screen.queryByRole('button', { name: /download/i })).toBeNull();
    expect(api.generateSunoSong).toHaveBeenCalledExactlyOnceWith(
      { operation: 'create', submissionId: expect.any(String), ...props }, { silent: true },
    );
  });

  it('covers an explicitly selected library draft using its original lyrics only when chosen', async () => {
    render(<SunoMcpPanel {...props} />);
    fireEvent.change(await loadTools(), { target: { value: 'cover' } });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'demo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search Suno library' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use as source' }));
    expect(api.lookupSunoSong).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use source lyrics' }));
    await screen.findByText('Original chorus');
    fireEvent.click(screen.getByRole('button', { name: 'Cover on Suno (uses credits)' }));
    await screen.findByRole('link', { name: 'Open result 1 on Suno' });
    expect(api.listSunoLibrary).toHaveBeenCalledExactlyOnceWith({ query: 'demo' }, { silent: true });
    expect(api.generateSunoSong).toHaveBeenCalledExactlyOnceWith({
      operation: 'cover', id: source.id, style: props.prompt, lyrics: 'Original chorus', submissionId: expect.any(String),
    }, { silent: true });
  });

  it('preserves the same submission key when the user explicitly retries an unchanged ambiguous request', async () => {
    api.generateSunoSong.mockRejectedValueOnce(new Error('Check Suno before resubmitting.'));
    render(<SunoMcpPanel {...props} />);
    await loadTools();
    fireEvent.click(screen.getByRole('button', { name: 'Create on Suno (uses credits)' }));
    await screen.findByRole('alert');
    expect(api.generateSunoSong).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Create on Suno (uses credits)' }));
    await screen.findByRole('link', { name: 'Open result 1 on Suno' });
    expect(api.generateSunoSong.mock.calls[1]).toEqual(api.generateSunoSong.mock.calls[0]);
  });
});
