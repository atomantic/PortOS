import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import DawTimeline, { HEADER_WIDTH_REM } from './DawTimeline';

afterEach(cleanup);

// 120 BPM in 4/4: one bar is two seconds, so eight bars last 16.
const baseSession = (fields = {}) => ({ id: 'daw-demo', bpm: 120, timeSignature: [4, 4], bars: 8, loopRange: null, groups: [], lanes: [], ...fields });

function mount({ session = baseSession(), position = 0 } = {}) {
  const engine = { position: vi.fn(() => position) };
  const onSeek = vi.fn();
  let current;
  function Harness() {
    const [value, setValue] = useState(session);
    current = value;
    return <DawTimeline session={value} seconds={16} sources={{}} engine={engine} playing={false} positionRevision={0}
      pxPerSec={40} snap="bar" selection={null} onSelect={() => {}} onEdit={setValue} onSeek={onSeek} />;
  }
  render(<Harness />);
  return { engine, onSeek, range: () => current.loopRange };
}

describe('DawTimeline loop range without a pointer', () => {
  it('starts four bars at the playhead, changes either end and clears, keeping focus on the button', async () => {
    const user = userEvent.setup();
    const { range } = mount({ position: 3 });

    screen.getByRole('button', { name: 'Loop' }).focus();
    await user.keyboard('{Enter}');
    expect(range()).toEqual({ startSec: 2, endSec: 10 });
    expect(screen.getByRole('button', { name: 'Clear loop' })).toHaveFocus();

    await user.selectOptions(screen.getByLabelText('First bar'), '4');
    await user.selectOptions(screen.getByLabelText('Last bar'), '6');
    expect(range()).toEqual({ startSec: 6, endSec: 12 });

    screen.getByRole('button', { name: 'Clear loop' }).focus();
    await user.keyboard(' ');
    expect(range()).toBeNull();
    expect(screen.getByRole('button', { name: 'Loop' })).toHaveFocus();
  });

  it('never ends before it starts and stays inside the song', async () => {
    const user = userEvent.setup();
    const { range } = mount({ position: 14 });

    await user.click(screen.getByRole('button', { name: 'Loop' }));
    expect(range()).toEqual({ startSec: 14, endSec: 16 });

    await user.selectOptions(screen.getByLabelText('Last bar'), '2');
    expect(range()).toEqual({ startSec: 2, endSec: 4 });
    await user.selectOptions(screen.getByLabelText('First bar'), '5');
    expect(range()).toEqual({ startSec: 8, endSec: 10 });
  });

  it('leaves an end that was dragged off the grid alone when the other end changes', async () => {
    const user = userEvent.setup();
    const { range } = mount({ session: baseSession({ loopRange: { startSec: 4.5, endSec: 11.25 } }) });
    expect(screen.getByLabelText('First bar')).toHaveValue('3');
    expect(screen.getByLabelText('Last bar')).toHaveValue('6');

    await user.selectOptions(screen.getByLabelText('First bar'), '2');
    expect(range()).toEqual({ startSec: 2, endSec: 11.25 });
  });
});

describe('DawTimeline scroll area', () => {
  it('keeps what takes focus out from under the sticky lane headers', () => {
    mount();
    const area = document.querySelector('[data-daw-timeline]');
    const corner = screen.getByRole('button', { name: 'Loop' }).parentElement;
    expect(corner.style.width).toBe(`${HEADER_WIDTH_REM}rem`);
    expect(area.style.scrollPaddingLeft).toBe(corner.style.width);
  });
});

describe('DawTimeline ruler keys', () => {
  it('moves one bar from where the song is now, not from where it was last drawn, and stops at the last bar', async () => {
    const user = userEvent.setup();
    const { engine, onSeek } = mount();
    const ruler = screen.getByRole('slider', { name: 'Timeline ruler' });
    engine.position.mockReturnValue(9); // playback moved on without a render
    await user.tab();
    await user.tab();
    expect(ruler).toHaveFocus();
    expect(ruler).toHaveAttribute('aria-valuetext', 'Bar 5');
    await user.keyboard('{ArrowRight}{ArrowLeft}{End}{Home}');
    expect(onSeek.mock.calls).toEqual([[10], [6], [14], [0]]);
    engine.position.mockReturnValue(15);
    await user.keyboard('{ArrowRight}');
    expect(onSeek).toHaveBeenLastCalledWith(14);
  });
});
