import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({ getStoryboard: vi.fn() }));
vi.mock('../../services/apiStoryboards.js', () => new Proxy({ getStoryboard: api.getStoryboard }, {
  get: (target, key) => (key in target ? target[key] : key === 'then' ? undefined : vi.fn()),
  has: () => true,
}));
vi.mock('../../services/apiImageVideo.js', () => ({ createBlankSketch: vi.fn() }));
vi.mock('../../services/apiMoodBoard.js', () => ({ listMoodBoardNames: vi.fn(async () => []) }));
const socket = vi.hoisted(() => {
  const handlers = new Map();
  return {
    emit: (event, payload) => { for (const handler of handlers.get(event) || []) handler(payload); },
    on: vi.fn((event, handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    }),
    off: vi.fn((event, handler) => handlers.get(event)?.delete(handler)),
  };
});
vi.mock('../../services/socket', () => ({ default: socket }));
vi.mock('../ui/Toast');
vi.mock('../threads/RecordThreadsStrip', () => ({ default: ({ kind, id, label }) => <div data-testid="threads-strip">{`${kind}|${id}|${label}`}</div> }));
vi.mock('./BeatSection', () => ({ default: () => null }));
vi.mock('./PlotBeatsDrawer', () => ({ default: () => null }));
vi.mock('./SongBriefDrawer', () => ({ default: () => null }));
vi.mock('./StoryboardPlayer', () => ({ default: () => null }));
vi.mock('./PanelDrawer', () => ({ default: () => null }));
vi.mock('./MakeEmptyPanels', () => ({ default: () => null }));
vi.mock('../creative-director/VideoDraftDrawer', () => ({ default: () => null }));

import StoryboardEditor from './StoryboardEditor';

const board = (updatedAt, name) => ({ id: 'sb-1', name, updatedAt, aspectRatio: '16:9', beats: [] });
const renderEditor = () => render(
  <MemoryRouter><StoryboardEditor boardId="sb-1" boardPath="/storyboards/sb-1" /></MemoryRouter>,
);
const nameShown = (name) => screen.queryByDisplayValue(name);

afterEach(() => { cleanup(); api.getStoryboard.mockReset(); });

describe('StoryboardEditor thread refs', () => {
  it('shows attached threads on a standalone board, labelled with the board name', async () => {
    api.getStoryboard.mockResolvedValueOnce(board('2026-01-02', 'Rink Day'));
    renderEditor();
    expect((await screen.findByTestId('threads-strip')).textContent).toBe('storyboard|sb-1|Rink Day');
  });

  it('labels the embedded Add to thread button with the board name, not the id', async () => {
    api.getStoryboard.mockResolvedValueOnce(board('2026-01-02', 'Rink Day'));
    render(<MemoryRouter><StoryboardEditor boardId="sb-1" boardPath="/storyboards/sb-1" embedded /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'Add storyboard "Rink Day" to Brain thread' })).toBeInTheDocument();
    expect(screen.queryByTestId('threads-strip')).toBeNull();
  });
});

describe('StoryboardEditor storyboard:changed', () => {
  it('re-reads only for its own board and keeps the newer record', async () => {
    api.getStoryboard.mockResolvedValueOnce(board('2026-01-02', 'First name'));
    renderEditor();
    expect(await screen.findByDisplayValue('First name')).toBeInTheDocument();
    expect(api.getStoryboard).toHaveBeenCalledTimes(1);

    await act(async () => { socket.emit('storyboard:changed', { id: 'sb-other' }); });
    expect(api.getStoryboard).toHaveBeenCalledTimes(1);

    api.getStoryboard.mockResolvedValueOnce(board('2026-01-03', 'Second name'));
    await act(async () => { socket.emit('storyboard:changed', { id: 'sb-1' }); });
    expect(await screen.findByDisplayValue('Second name')).toBeInTheDocument();

    api.getStoryboard.mockResolvedValueOnce(board('2026-01-01', 'Stale name'));
    await act(async () => { socket.emit('storyboard:changed', { id: 'sb-1' }); });
    expect(api.getStoryboard).toHaveBeenCalledTimes(3);
    expect(nameShown('Stale name')).toBeNull();
    expect(screen.getByDisplayValue('Second name')).toBeInTheDocument();
  });

  it('clears the board when it was deleted elsewhere (404)', async () => {
    api.getStoryboard.mockResolvedValueOnce(board('2026-01-02', 'First name'));
    renderEditor();
    expect(await screen.findByDisplayValue('First name')).toBeInTheDocument();
    api.getStoryboard.mockRejectedValueOnce(Object.assign(new Error('gone'), { status: 404 }));
    await act(async () => { socket.emit('storyboard:changed', { id: 'sb-1' }); });
    await vi.waitFor(() => expect(nameShown('First name')).toBeNull());
  });
});
