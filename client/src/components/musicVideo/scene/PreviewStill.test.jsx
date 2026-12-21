import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import PreviewStill, { FullSizeStillsContext } from './PreviewStill.jsx';

const scene = { sceneId: 's1' };
afterEach(cleanup);

describe('PreviewStill', () => {
  it('draws the cover derivative and falls back to the original when it fails', () => {
    const { container } = render(<PreviewStill projectId="p1" scene={scene} imageId="a.png" alt="" />);
    const img = container.querySelector('img');
    expect(img.getAttribute('src')).toBe('/data/image-covers/a.webp');
    fireEvent.error(img);
    expect(img.getAttribute('src')).toBe('/data/images/a.png');
  });

  it('draws the original when the stage is wider than the derivative', () => {
    const { container } = render(
      <FullSizeStillsContext.Provider value={true}><PreviewStill projectId="p1" scene={scene} imageId="a.png" alt="" /></FullSizeStillsContext.Provider>,
    );
    expect(container.querySelector('img').getAttribute('src')).toBe('/data/images/a.png');
  });
});
