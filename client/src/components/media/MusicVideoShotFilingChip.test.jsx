import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation, useSearchParams } from '../../lib/router/index.js';
import MusicVideoShotFilingChip from './MusicVideoShotFilingChip';
import { musicVideoFilingFields } from '../../lib/musicVideoFiling.js';

function Probe() {
  const [searchParams] = useSearchParams();
  return <p data-testid="probe">{`${useLocation().search}|${JSON.stringify(musicVideoFilingFields(searchParams))}`}</p>;
}

const mount = (path) => render(<MemoryRouter initialEntries={[path]}><MusicVideoShotFilingChip /><Probe /></MemoryRouter>);

// The chip and the request read the same URL, so the form never files a render the chip doesn't show.
describe('MusicVideoShotFilingChip', () => {
  it('names the shot, links to it and falls back to project-only filing when cleared', () => {
    mount('/media/video?musicVideo=mv-a&musicVideoShot=shot-1&sourceImageFile=a.png');
    expect(screen.getByRole('status')).toHaveTextContent('Rendering for music video shot shot-1');
    expect(screen.getByRole('link', { name: 'Open shot' })).toHaveAttribute('href', '/music-video/mv-a/produce#scene-shot-1');
    expect(screen.getByTestId('probe').textContent).toContain('{"musicVideo":{"projectId":"mv-a","sceneId":"shot-1","promptAsTyped":true,"candidate":true}}');
    fireEvent.click(screen.getByRole('button', { name: "Don't add to shot" }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByTestId('probe').textContent).toBe('?musicVideo=mv-a&sourceImageFile=a.png|{"musicVideoProjectId":"mv-a"}');
  });

  it('shows nothing for a video without a shot', () => {
    mount('/media/video?musicVideo=mv-a');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
