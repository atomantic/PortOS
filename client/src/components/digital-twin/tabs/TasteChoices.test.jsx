import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import TasteChoices from './TasteChoices';

vi.mock('../../../services/apiDigitalTwin.js', () => ({ getTasteReactions: vi.fn() }));
import { getTasteReactions } from '../../../services/apiDigitalTwin.js';

const row = (key, link, over) => ({ key, link, verdict: 'like', strength: 2, domain: 'image', source: 'annotation', at: '2026-01-02T00:00:00.000Z', subject: `text ${key}`, note: '', context: null, ...over });
const show = () => render(<MemoryRouter><TasteChoices /></MemoryRouter>);

describe('TasteChoices', () => {
  beforeEach(() => getTasteReactions.mockReset());

  it('links each reaction to its board, media item, commission run or project', async () => {
    getTasteReactions.mockResolvedValue({
      reactions: [
        row('a', '/mood-boards/b-1'), row('b', '/media/history?preview=image%3Aa.png'),
        row('c', '/creative-commission/c-1?run=run-1', { verdict: 'dislike', note: 'Too stiff' }), row('d', '/music-video/mv-1/publish'),
      ],
      sources: [{ source: 'annotation', state: 'ready', count: 1200 }, { source: 'board', state: 'unavailable', count: null }],
    });
    show();
    expect(await screen.findByRole('link', { name: 'text a' })).toHaveAttribute('href', '/mood-boards/b-1');
    expect(screen.getByRole('link', { name: 'text b' })).toHaveAttribute('href', '/media/history?preview=image%3Aa.png');
    expect(screen.getByRole('link', { name: 'Too stiff' })).toHaveAttribute('href', '/creative-commission/c-1?run=run-1');
    expect(screen.getByRole('link', { name: 'text d' })).toHaveAttribute('href', '/music-video/mv-1/publish');
    expect(screen.getByText(/1,200/)).toBeInTheDocument();
    expect(screen.getByText(/Not available now: mood board/)).toBeInTheDocument();
  });

  it('shows a failed read as a failure and reads again on retry', async () => {
    getTasteReactions.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ reactions: [], sources: [] });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/Nothing yet/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
