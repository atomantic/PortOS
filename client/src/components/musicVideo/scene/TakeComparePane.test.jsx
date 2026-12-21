import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

vi.mock('../../../hooks/useVideoFileSrc.js', () => ({
  useVideoFileSrc: () => ({ src: '/data/videos/take-a.mp4', resolving: false, fps: 24, modelId: null, retry: () => {} }),
}));

const { default: TakeComparePane } = await import('./TakeComparePane.jsx');

const take = { assetId: 'take-a', takeId: 'take-a-id', tier: 'draft', provider: 'local' };
const baseScene = { sceneId: 's-1', startSec: 0, endSec: 4, videoHistoryId: 'take-a', frameFit: 'fill' };

function renderPane(scene) {
  return render(
    <TakeComparePane scene={scene} take={take} label="A" aspect="16:9" audioRef={{ current: null }}
      time={0} hidden={false} matched focused={false} onSelect={() => {}} busy={false} />,
  );
}

describe('TakeComparePane mirrored shots', () => {
  it('flips both take videos when the shot is mirrored', () => {
    const { container } = renderPane({ ...baseScene, mirror: true });
    const video = container.querySelector('video');
    expect(video.style.transform).toBe('scaleX(-1)');
  });

  it('leaves the take video unflipped when the shot is not mirrored', () => {
    const { container } = renderPane(baseScene);
    const video = container.querySelector('video');
    expect(video.style.transform).toBe('');
  });
});
