import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import FilmLookStudio from './FilmLookStudio.jsx';

vi.mock('./FilmLookControls.jsx', () => ({
  default: ({ previewSrc }) => <div data-testid="controls-preview-src">{previewSrc || ''}</div>,
}));
vi.mock('./FilmLookPreview.jsx', () => ({
  default: ({ src, alt }) => <img data-testid="studio-preview" src={src} alt={alt} />,
}));

const SAMPLES = [
  { id: 's1', label: 'Shot 1 · scene-a', src: '/poster-a.jpg' },
  { id: 's2', label: 'Shot 2 · scene-b', src: '/poster-b.jpg' },
];

describe('FilmLookStudio', () => {
  it('uses playheadSrc by default, lets a picked sample win over playhead, and falls back to the first sample', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <FilmLookStudio
        samples={SAMPLES}
        playheadSrc="/playhead.jpg"
        playheadLabel="Shot 1"
        look={null}
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId('studio-preview')).toHaveAttribute('src', '/playhead.jpg');
    expect(screen.getByTestId('studio-preview')).toHaveAttribute('alt', 'Playhead · Shot 1');

    await user.selectOptions(screen.getByLabelText('Sample'), 's2');
    expect(screen.getByTestId('studio-preview')).toHaveAttribute('src', '/poster-b.jpg');
    expect(screen.getByTestId('studio-preview')).toHaveAttribute('alt', 'Shot 2 · scene-b');

    await user.selectOptions(screen.getByLabelText('Sample'), '');
    rerender(
      <FilmLookStudio
        samples={SAMPLES}
        playheadSrc={null}
        playheadLabel={null}
        look={null}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByTestId('studio-preview')).toHaveAttribute('src', '/poster-a.jpg');
    expect(screen.getByTestId('controls-preview-src')).toHaveTextContent('/poster-a.jpg');
  });
});
