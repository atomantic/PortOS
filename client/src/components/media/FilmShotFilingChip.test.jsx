import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation, useSearchParams } from '../../lib/router/index.js';
import FilmShotFilingChip from './FilmShotFilingChip';
import { filmFilingFields } from '../../lib/filmFiling.js';

function Probe() {
  const [searchParams] = useSearchParams();
  return <p data-testid="probe">{`${useLocation().search}|${JSON.stringify(filmFilingFields(searchParams))}`}</p>;
}

const mount = (path) => render(<MemoryRouter initialEntries={[path]}><FilmShotFilingChip /><Probe /></MemoryRouter>);

// The chip and the request read the same URL, so the form never files a render the chip doesn't show.
describe('FilmShotFilingChip', () => {
  it('names the shot, links back to it and stops filing on request', () => {
    mount('/media/video?film=work-1&filmDraft=draft-1&filmShot=pier&sourceImageFile=pier.png');
    expect(screen.getByRole('status')).toHaveTextContent('Rendering for Film shot pier');
    expect(screen.getByRole('link', { name: 'Open shot' })).toHaveAttribute('href', '/film/work-1/shot/pier');
    expect(screen.getByTestId('probe').textContent).toContain('{"filmShot":{"workId":"work-1","draftId":"draft-1","shotId":"pier"}}');
    fireEvent.click(screen.getByRole('button', { name: "Don't add" }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByTestId('probe').textContent).toBe('?sourceImageFile=pier.png|{}');
  });

  it('shows nothing and files nothing without a complete shot', () => {
    mount('/media/image?film=work-1&filmShot=pier');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByTestId('probe').textContent).toBe('?film=work-1&filmShot=pier|{}');
  });
});
