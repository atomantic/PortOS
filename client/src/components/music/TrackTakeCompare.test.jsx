import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import TrackTakeCompare from './TrackTakeCompare';

const takes = [
  { id: 'a', audioFilename: 'a.mp3', title: 'First', durationSec: 100 },
  { id: 'b', audioFilename: 'b.mp3', title: 'Second', durationSec: 100 },
  { id: 'c', audioFilename: 'c.mp3', title: 'Third', durationSec: 100 },
];
const audio = (side) => screen.getByTestId(`take-compare-audio-${side}`);

beforeEach(() => {
  vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TrackTakeCompare', () => {
  it('switches between two chosen takes at the same second and keeps playing', () => {
    render(<TrackTakeCompare takes={takes} activeFilename="a.mp3" />);
    expect(audio('a')).toHaveAttribute('src', '/data/music/a.mp3');
    expect(audio('b')).toHaveAttribute('src', '/data/music/b.mp3');
    fireEvent.click(screen.getByRole('button', { name: 'Play comparison' }));
    audio('a').currentTime = 42;

    fireEvent.click(screen.getByRole('button', { name: /Switch to B/ }));
    expect(audio('b').currentTime).toBe(42);
    expect(window.HTMLMediaElement.prototype.play.mock.contexts.at(-1)).toBe(audio('b'));
    expect(window.HTMLMediaElement.prototype.pause.mock.contexts.at(-1)).toBe(audio('a'));

    audio('b').currentTime = 50;
    fireEvent.click(screen.getByRole('button', { name: /Switch to A/ }));
    expect(audio('a').currentTime).toBe(50);
  });

  it('keeps the place when a different take is chosen', () => {
    render(<TrackTakeCompare takes={takes} activeFilename="a.mp3" />);
    fireEvent.change(screen.getByRole('slider', { name: 'Comparison position' }), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText(/^Take B/), { target: { value: 'c' } });
    fireEvent.loadedMetadata(audio('b'));
    expect(audio('b')).toHaveAttribute('src', '/data/music/c.mp3');
    expect(audio('b').currentTime).toBe(30);
  });
});
