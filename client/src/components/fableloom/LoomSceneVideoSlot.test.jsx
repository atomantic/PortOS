import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import LoomSceneVideoSlot from './LoomSceneVideoSlot.jsx';

describe('LoomSceneVideoSlot', () => {
  let pauseMock;
  let playMock;

  beforeEach(() => {
    pauseMock = vi.fn();
    playMock = vi.fn(() => Promise.resolve());
    HTMLMediaElement.prototype.pause = pauseMock;
    HTMLMediaElement.prototype.play = playMock;
  });

  afterEach(() => {
    delete HTMLMediaElement.prototype.pause;
    delete HTMLMediaElement.prototype.play;
  });

  it('renders a pause toggle in compact mode that does not trigger onInteract', () => {
    const onInteract = vi.fn();
    const { container } = render(
      <LoomSceneVideoSlot
        videoHistoryId="vid-1"
        compact
        title="Opening Scene"
        previewItemClass="col-start-1 row-start-1"
        onInteract={onInteract}
      />,
    );
    fireEvent.play(container.querySelector('video'));
    const toggle = screen.getByRole('button', { name: 'Pause preview' });
    fireEvent.pointerDown(toggle);
    fireEvent.click(toggle);
    expect(pauseMock).toHaveBeenCalledTimes(1);
    expect(onInteract).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Play preview' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('renders a bare <video controls> without a custom toggle when not compact', () => {
    const { container } = render(
      <LoomSceneVideoSlot
        videoHistoryId="vid-1"
        compact={false}
        title="Opening Scene"
        previewItemClass=""
        onInteract={vi.fn()}
      />,
    );
    expect(container.firstChild.tagName).toBe('VIDEO');
    expect(container.firstChild).toHaveAttribute('controls');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
