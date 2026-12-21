import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import FilmChapters from './FilmChapters.jsx';
import { filmScript } from '../../lib/filmScript.js';

const copy = vi.hoisted(() => vi.fn());
vi.mock('../../lib/clipboard.js', () => ({ copyToClipboard: copy }));
vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: [], updateData: vi.fn() }) }));

const chapter = (id, seconds) => `[[CHAPTER ${id} | ${id[0].toUpperCase()}${id.slice(1)}]]\n[[SHOT ${id}1 ${seconds}s | wide]]\nAction.\n`;
const show = (body) => render(<MemoryRouter><FilmChapters workId="w" workTitle="Harbor" body={body} plan={filmScript(body)}
  revision={null} onChange={vi.fn()} onJump={vi.fn()} /></MemoryRouter>);

beforeEach(() => copy.mockReset());

describe('Copy chapter times', () => {
  it('puts the 0:00 Title lines YouTube accepts on the clipboard', () => {
    show([chapter('arrival', 12), chapter('storm', 75), chapter('home', 20)].join('\n'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy chapter times' }));
    expect(copy).toHaveBeenCalledWith('0:00 Arrival\n0:12 Storm\n1:27 Home', 'Chapter times copied');
  });

  it('is disabled with the reason when fewer than three chapters qualify', () => {
    show([chapter('arrival', 12), chapter('storm', 75)].join('\n'));
    const button = screen.getByRole('button', { name: 'Copy chapter times' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/at least 3 chapters/);
  });
});
