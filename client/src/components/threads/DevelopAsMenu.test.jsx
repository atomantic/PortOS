import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import DevelopAsMenu from './DevelopAsMenu';
import DevelopedAsLinks from './DevelopedAsLinks';
import toast from '../ui/Toast';
import { showBoardUndoToast } from '../ui/BoardUndoToast';
import { developIdea, listThreads, undevelopIdea } from '../../services/apiBrainThreads.js';

vi.mock('../../services/apiBrainThreads.js', () => ({ developIdea: vi.fn(), listThreads: vi.fn(), undevelopIdea: vi.fn() }));
vi.mock('../../services/apiWritersRoom.js', () => ({ listWritersRoomWorks: vi.fn(async () => ({ items: [{ id: 'w1', title: 'Lighthouse Film' }] })) }));
vi.mock('../../services/apiMusicVideoProjects.js', () => ({ listMusicVideoProjectPicker: vi.fn(async () => ({ items: [{ id: 'm1', name: 'Lighthouse MV' }] })) }));
vi.mock('../../services/apiStoryboards.js', () => ({ listStoryboards: vi.fn(async () => { throw new Error('down'); }) }));
vi.mock('../../services/apiStoryBuilder.js', () => ({ listStorySessionsPage: vi.fn(async () => ({ items: [{ id: 's1', title: 'Lighthouse Story' }] })) }));
const { socketMock } = vi.hoisted(() => ({ socketMock: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../../services/socket', () => ({ default: socketMock }));
const navigate = vi.hoisted(() => vi.fn());
vi.mock('../../lib/router/index.js', async (orig) => ({ ...(await orig()), useNavigate: () => navigate }));
vi.mock('../ui/Toast');
vi.mock('../ui/BoardUndoToast', () => ({ showBoardUndoToast: vi.fn() }));

const wrap = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);

describe('DevelopAsMenu', () => {
  beforeEach(() => vi.clearAllMocks());

  it('develops the idea as a Music Video and opens its setup page', async () => {
    developIdea.mockResolvedValue({ target: { openPath: '/music-video/mv-1/setup' } });
    wrap(<DevelopAsMenu source={{ kind: 'brain.idea', id: 'idea-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Develop as/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Music Video/ }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/music-video/mv-1/setup'));
    expect(developIdea).toHaveBeenCalledWith({ kind: 'brain.idea', id: 'idea-1' }, 'music-video');
  });

  it('starts no project from the saved text while the source has unsaved edits', async () => {
    wrap(<DevelopAsMenu source={{ kind: 'catalog.ingredient', id: 'idea-1' }} unsaved />);
    fireEvent.click(screen.getByRole('button', { name: /Develop as/ }));
    expect(await screen.findByRole('group', { name: 'Save your changes first' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Music Video/ })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: /Link to a project/ })).toBeEnabled();
  });

  it('says that the clip was left out before it opens the project', async () => {
    developIdea.mockResolvedValue({ leftOut: 'clip', target: { openPath: '/film/w1' } });
    wrap(<DevelopAsMenu source={{ kind: 'creative.sketch', id: 's-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Develop as/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Screenplay/ }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/film/w1'));
    expect(toast.warning).toHaveBeenCalledWith('The clip is not in it yet. It is in Media History.');
  });

  it('offers Storyboard and opens the new board', async () => {
    developIdea.mockResolvedValue({ target: { openPath: '/storyboards/sb-1' } });
    wrap(<DevelopAsMenu source={{ kind: 'brain.idea', id: 'idea-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Develop as/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Storyboard/ }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/storyboards/sb-1'));
    expect(developIdea).toHaveBeenCalledWith({ kind: 'brain.idea', id: 'idea-1' }, 'storyboard');
  });

  it('offers Story Builder and opens the new story', async () => {
    developIdea.mockResolvedValue({ target: { openPath: '/story-builder/s9/idea' } });
    wrap(<DevelopAsMenu source={{ kind: 'brain.idea', id: 'idea-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Develop as/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Story Builder story/ }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/story-builder/s9/idea'));
    expect(developIdea).toHaveBeenCalledWith({ kind: 'brain.idea', id: 'idea-1' }, 'story-builder');
  });

  it('links an existing project from any suite without navigating, tolerating one failed list', async () => {
    developIdea.mockResolvedValue({ target: { openPath: '/film/w1' } });
    wrap(<DevelopAsMenu source={{ kind: 'brain.idea', id: 'idea-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Develop as/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Link to a project/ }));
    fireEvent.focus(await screen.findByRole('combobox'));
    expect(await screen.findByText('Lighthouse MV')).toBeInTheDocument();
    expect(screen.getByText(/1 project list failed to load/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Lighthouse Film'));
    await waitFor(() => expect(developIdea).toHaveBeenCalledWith({ kind: 'brain.idea', id: 'idea-1' }, 'screenplay', { targetId: 'w1' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Linked to Lighthouse Film'));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('offers the targets a sketch asks for, in that order', async () => {
    developIdea.mockResolvedValue({ target: { openPath: '/mood-boards/mb-1' } });
    wrap(<DevelopAsMenu source={{ kind: 'creative.sketch', id: 's-1' }} targets={['mood-board', 'catalog-idea', 'track']} />);
    fireEvent.click(screen.getByRole('button', { name: /Develop as/ }));
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual(['Mood board', 'Catalog idea', 'Track', 'Link to a project…']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mood board' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/mood-boards/mb-1'));
    expect(developIdea).toHaveBeenCalledWith({ kind: 'creative.sketch', id: 's-1' }, 'mood-board');
  });

  it('uses a caller label and reports when the seed text was cut', async () => {
    developIdea.mockResolvedValue({ target: { openPath: '/music-video/mv-1/setup' }, truncated: { field: 'concept.prompt', limit: 8000, length: 9500 } });
    wrap(<DevelopAsMenu source={{ kind: 'creative.sketch', id: 'draft-1' }} label="Develop this draft as…" />);
    fireEvent.click(screen.getByRole('button', { name: 'Develop this draft as…' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Music Video/ }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/music-video/mv-1/setup'));
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('8,000 of 9,500'));
  });

  it('stays put when the request fails', async () => {
    developIdea.mockRejectedValue(new Error('nope'));
    wrap(<DevelopAsMenu source={{ kind: 'brain.idea', id: 'idea-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Develop as/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Screenplay/ }));
    await waitFor(() => expect(developIdea).toHaveBeenCalled());
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('DevelopedAsLinks', () => {
  it('links the screenplay and Music Video from threads that reference the idea', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs: [
      { kind: 'brain.idea', id: 'idea-1', label: 'Idea' },
      { kind: 'work', id: 'w1', label: 'Lighthouse' },
      { kind: 'music-video', id: 'm1', label: 'Lighthouse MV' },
      { kind: 'storyboard', id: 's1', label: 'Lighthouse Board' },
    ] }] });
    wrap(<DevelopedAsLinks kind="brain.idea" id="idea-1" />);
    expect(await screen.findByRole('link', { name: 'Lighthouse' })).toHaveAttribute('href', '/film/w1');
    expect(screen.getByRole('link', { name: 'Lighthouse MV' })).toHaveAttribute('href', '/music-video/m1/setup');
    expect(screen.getByRole('link', { name: 'Lighthouse Board' })).toHaveAttribute('href', '/storyboards/s1');
    expect(listThreads).toHaveBeenCalledWith(expect.objectContaining({ refKind: 'brain.idea', refId: 'idea-1' }), { silent: true });
  });

  it('keeps the development link after its thread is done', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', status: 'done', refs: [{ kind: 'work', id: 'w1', label: 'Lighthouse' }] }] });
    wrap(<DevelopedAsLinks kind="brain.idea" id="idea-1" />);
    expect(await screen.findByRole('link', { name: 'Lighthouse' })).toHaveAttribute('href', '/film/w1');
    expect(listThreads.mock.calls[0][0]).not.toHaveProperty('status');
  });

  it('unlinks a wrong project, and links it again on Undo', async () => {
    undevelopIdea.mockResolvedValue({ unlinked: true });
    developIdea.mockResolvedValue({ thread: {} });
    const source = { kind: 'catalog.ingredient', id: 'c1' };
    wrap(<DevelopedAsLinks kind={source.kind} id={source.id} threads={[{ id: 't', refs: [{ kind: 'work', id: 'w1', label: 'Lighthouse' }] }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Lighthouse' }));
    await waitFor(() => expect(showBoardUndoToast).toHaveBeenCalledOnce());
    expect(undevelopIdea).toHaveBeenCalledExactlyOnceWith(source, { kind: 'work', id: 'w1' });
    expect(await showBoardUndoToast.mock.calls[0][1]()).toBe(true);
    expect(developIdea).toHaveBeenCalledWith(source, 'screenplay', { targetId: 'w1' });
  });

  it('renders supplied threads without issuing its own request', () => {
    wrap(<DevelopedAsLinks kind="brain.idea" id="idea-1" threads={[{ id: 't', refs: [{ kind: 'work', id: 'w1', label: 'Lighthouse' }] }]} />);
    expect(screen.getByRole('link', { name: 'Lighthouse' })).toHaveAttribute('href', '/film/w1');
    expect(listThreads).not.toHaveBeenCalled();
  });
});
