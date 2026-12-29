import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { filmScript } from '../../lib/filmScript.js';
import { filmStartInputs, filmStartSignature } from '../../../../server/lib/film/filmStartCheck.js';
import { checkFilmStarts, saveFilmStartFrame } from '../../services/apiFilm';
import toast from '../ui/Toast';
import FilmStartCheck from './FilmStartCheck.jsx';

vi.mock('../../services/apiFilm', () => ({ checkFilmStarts: vi.fn(), saveFilmStartFrame: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

const plan = (takes) => filmScript(['INT. ROOM - DAY', '[[SHOT A1 2s]]', ...takes.map((take) => `[[TAKE ${take}]]`), 'Action.'].join('\n')).scenes;
const scenes = plan(['blue.mp4', 'red.png']);
const finishing = { shots: {} };
const signature = filmStartSignature(filmStartInputs(scenes[0], finishing));
const row = { shotId: 'A1', number: 1, clip: 'blue.mp4', still: 'red.png', status: 'different', signature, headPreview: 'data:image/jpeg;base64,aGVhZA==', stillPreview: 'data:image/jpeg;base64,c3RpbGw=' };
const revision = { id: 'wr-draft-1', contentHash: 'a'.repeat(64) };

describe('FilmStartCheck', () => {
  const onSaved = vi.fn();
  const onKeep = vi.fn();
  const props = { workId: 'wr-1', revision, scenes, stableIds: new Set(['A1']), finishing, onSaved, onKeep, onOpenShot: vi.fn() };
  const open = async (more) => {
    const view = render(<FilmStartCheck {...props} {...more} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check start stills' }));
    const item = await screen.findByRole('listitem', { name: 'Shot 1 A1' });
    return { ...view, item: within(item) };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    checkFilmStarts.mockResolvedValue({ shots: [row] });
  });

  it('shows the still beside the clip picture and saves it against the saved draft', async () => {
    saveFilmStartFrame.mockResolvedValue({ filename: 'handoff-blue-0.png', work: { id: 'wr-1' } });
    const { item } = await open();
    expect(item.getByAltText('Start still')).toHaveAttribute('src', row.stillPreview);
    expect(item.getByAltText('Clip first picture')).toHaveAttribute('src', row.headPreview);
    fireEvent.click(item.getByRole('button', { name: 'Use clip picture as start' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: 'wr-1' }, revision));
    expect(saveFilmStartFrame).toHaveBeenCalledWith('wr-1', 'A1', { draftVersionId: revision.id, expectedContentHash: revision.contentHash, signature }, { silent: true });
    expect(item.getByText('Saved. The next clip starts from handoff-blue-0.png.')).toBeInTheDocument();
  });

  it('records an intentional start, and withdraws the comparison when the take or trim changes', async () => {
    const { item, rerender } = await open();
    fireEvent.click(item.getByRole('button', { name: 'Keep this start' }));
    expect(onKeep).toHaveBeenCalledWith('A1', signature);
    rerender(<FilmStartCheck {...props} finishing={{ shots: { A1: { keptStart: signature } } }} />);
    expect(item.getByText('You kept this start on purpose.')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Nothing left to review');
    for (const changed of [
      { finishing: { shots: { A1: { keptStart: signature, clipStartSec: 1 } } } },
      { finishing: { shots: {}, frame: { aspect: '1:1' } } },
      { scenes: plan(['other.mp4', 'red.png']) },
      { scenes: plan(['blue.mp4', 'green.png']) },
    ]) {
      rerender(<FilmStartCheck {...props} {...changed} />);
      expect(item.getByText(/changed since this check/)).toBeInTheDocument();
      expect(item.queryByRole('button', { name: 'Use clip picture as start' })).toBeNull();
    }
  });

  it('still explains a kept difference once it is put back up for review', async () => {
    checkFilmStarts.mockResolvedValue({ shots: [{ ...row, status: 'kept' }] });
    const { item } = await open();
    expect(item.getByText('The clip opens on a different picture than the still.')).toBeInTheDocument();
  });

  it('reports a conflicting save and leaves the script alone', async () => {
    saveFilmStartFrame.mockRejectedValue(new Error('The script changed since this check.'));
    const { item } = await open();
    fireEvent.click(item.getByRole('button', { name: 'Use clip picture as start' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not save the start still for A1: The script changed since this check.'));
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('is unavailable while work is unsaved', () => {
    render(<FilmStartCheck {...props} blocked="Save the script before checking start stills." />);
    expect(screen.getByRole('button', { name: 'Check start stills' })).toBeDisabled();
  });
});
