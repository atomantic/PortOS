import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';
import Film from './Film.jsx';
import { getWritersRoomWork, listWritersRoomWorks } from '../services/apiWritersRoom.js';

vi.mock('../services/apiWritersRoom.js', () => ({
  getWritersRoomWork: vi.fn(), listWritersRoomWorks: vi.fn(), createWritersRoomWork: vi.fn(),
}));

vi.mock('../services/apiCatalog.js', async importOriginal => ({
  ...await importOriginal(),
  listCatalogIngredientsForRef: vi.fn(async () => [{
    role: 'cast', ingredient: { id: 'c-1', type: 'character', name: 'Captain', payload: { physicalDescription: 'A long white beard.' } },
  }]),
}));

const draft = { id: 'example', title: 'A Journey', activeDraftBody: `Title: A Journey

EXT. HARBOUR - DAY

[[SHOT pier 4s | Long lens.]]
[[TAKE pier.png | Frame]]
[[TAKE test.mp4 | Motion]]
A boat drifts.

ME (V.O.)
My return.
[[SOUND A gull.]]

INT. CABIN - DAY

[[SHOT cabin 6s | Close.]]
A door opens.

CAPTAIN
Come in.` };

function Destination() {
  const { state, pathname, search } = useLocation();
  return <p>{pathname}{search} • {state.mediaPrompt}</p>;
}

function open(path) {
  render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/film" element={<Film />} />
    <Route path="/film/:workId" element={<Film />} />
    <Route path="/film/:workId/shot/:shotId" element={<Film />} />
    <Route path="/media/:kind" element={<Destination />} />
  </Routes></MemoryRouter>);
}

describe('Film', () => {
  it('opens a paged Writers Room draft, follows shots on the shared timeline and hands only the edited visual prompt to Video Gen', async () => {
    listWritersRoomWorks.mockResolvedValueOnce({ items: [{ id: 'example', title: 'A Journey', kind: 'screenplay' }], nextCursor: null, total: 1 });
    getWritersRoomWork.mockResolvedValue(draft);
    open('/film');
    fireEvent.click(await screen.findByRole('link', { name: /A Journey/ }));
    expect(await screen.findByText('A boat drifts.')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Frame' })).toHaveAttribute('src', '/data/images/pier.png');
    fireEvent.change(screen.getByLabelText('Take'), { target: { value: '1' } });
    expect(screen.getByLabelText('Motion')).toHaveAttribute('src', '/data/videos/test.mp4');
    fireEvent.click(screen.getByRole('button', { name: 'Cast' }));
    expect(await screen.findByText('A long white beard.')).toBeInTheDocument();
    const timeline = within(screen.getByRole('region', { name: 'Timeline' }));
    for (const lane of ['Scenes', 'Narration', 'Dialogue', 'Sound']) expect(timeline.getByText(lane)).toBeInTheDocument();
    expect(timeline.getByText('/ 0:10.00')).toBeInTheDocument();
    fireEvent.click(timeline.getByRole('button', { name: /Open shot cabin/ }));
    expect(await screen.findByText('Come in.', { selector: 'blockquote' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Motion')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Prepare a frame or clip'));
    const input = screen.getByLabelText('Visual prompt for this shot');
    expect(input.value).toBe('INT. CABIN - DAY\nClose.\nA door opens.');
    fireEvent.change(input, { target: { value: 'Slow push in.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open Video Gen' }));
    expect(await screen.findByText('/media/video • Slow push in.')).toBeInTheDocument();
  });

  it('opens a bookmarked shot and steps back to a frame prompt without narration', async () => {
    getWritersRoomWork.mockResolvedValue(draft);
    open('/film/example/shot/cabin');
    expect(await screen.findByText('Come in.', { selector: 'blockquote' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Previous shot' }));
    fireEvent.click(screen.getByText('Prepare a frame or clip'));
    fireEvent.click(screen.getByRole('button', { name: 'Open Image Gen' }));
    expect(await screen.findByText('/media/image • EXT. HARBOUR - DAY Long lens. A boat drifts.')).toBeInTheDocument();
  });

  it('offers the start on a stale link and does not show another shot as the selection', async () => {
    getWritersRoomWork.mockResolvedValue(draft);
    open('/film/example/shot/removed');
    expect(await screen.findByText('Open from the start')).toHaveAttribute('href', '/film/example');
    expect(screen.queryByText('A boat drifts.')).not.toBeInTheDocument();
  });
});
