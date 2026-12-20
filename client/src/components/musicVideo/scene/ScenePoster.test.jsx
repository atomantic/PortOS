import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import ScenePoster from './ScenePoster.jsx';

describe('ScenePoster', () => {
  it('flips a mirrored shot\'s own picture, and leaves a picture passed in for it as drawn', () => {
    const scene = { sceneId: 's1', referenceImageId: 'frame-a.png', mirror: true };
    const { container, rerender } = render(<ScenePoster scene={scene} className="w-full" />);
    expect(container.querySelector('img').style.transform).toBe('scaleX(-1)');
    rerender(<ScenePoster scene={scene} src="/data/images/panel.png" className="w-full" />);
    expect(container.querySelector('img').style.transform).toBe('');
  });
});
