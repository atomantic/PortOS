import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { FilmShotsPanel } from './FilmShotsPanel.jsx';

const scene = (sceneId, startSec) => ({
  sceneId, startSec, endSec: startSec + 4, estimated: false, direction: '', heading: sceneId,
  action: '', narration: [], dialogue: [], takes: [{ src: `/data/images/${sceneId}.png` }],
});

function renderRail(posters) {
  const scenes = [scene('door', 0), scene('table', 4)];
  const props = {
    plan: { sections: [], duration: 8, issues: [] }, scenes, shot: scenes[0], position: { t: 0 },
    select: vi.fn(), lines: [], recording: null, setRecording: vi.fn(), preview: null, read: false,
    blockedShots: new Set(), posters, takes: {}, onEdit: vi.fn(), onOpenEditor: vi.fn(),
  };
  return render(<FilmShotsPanel {...props} />);
}

describe('FilmShotsPanel rail', () => {
  it('loads the 512px WebP derivative for a shot still and falls back to the original on error', () => {
    const posters = new Map([['door', '/data/images/door.png']]);
    renderRail(posters);
    const rail = screen.getAllByRole('listitem')[0].querySelector('img');
    expect(rail.getAttribute('src')).toBe('/data/image-thumbnails/door.webp');
    fireEvent.error(rail);
    expect(rail.getAttribute('src')).toBe('/data/images/door.png');
  });
});
