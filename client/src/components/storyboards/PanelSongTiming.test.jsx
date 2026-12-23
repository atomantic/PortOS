import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { renderAndTypeOnMount } from '../../test/typeOnMount.jsx';
import PanelSongTiming from './PanelSongTiming';

const panel = { id: 'panel-a', seconds: 4 };
const span = { beforeSong: false, startSec: 10, endSec: 14, durationSec: 4, estimated: false, pastSong: false, lyricText: 'Here we go' };
const cues = [{ id: 'c1', text: 'Here we go', startSec: 11 }, { id: 'c2', text: 'Next line', startSec: 15.5 }];

describe('PanelSongTiming', () => {
  it('shows when the panel plays and what is sung over it', () => {
    render(<PanelSongTiming panel={panel} span={span} lyricCues={cues} onPatch={() => {}} />);
    expect(screen.getByText('0:10.00')).toBeTruthy();
    expect(screen.getByText('Here we go')).toBeTruthy();
    expect(screen.getByLabelText('Ends').value).toBe('14');
  });

  it('sets the panel length from its end, or from where a sung line starts', async () => {
    const onPatch = vi.fn();
    render(<PanelSongTiming panel={panel} span={span} lyricCues={cues} onPatch={onPatch} />);
    const end = screen.getByLabelText('Ends');
    fireEvent.change(end, { target: { value: '15.25' } });
    await act(async () => { fireEvent.blur(end); });
    expect(onPatch).toHaveBeenLastCalledWith({ seconds: 5.25 });
    fireEvent.change(screen.getByLabelText('End where a line starts'), { target: { value: '15.5' } });
    expect(onPatch).toHaveBeenLastCalledWith({ seconds: 5.5 });
  });

  it('reverts an end before the panel starts', () => {
    const onPatch = vi.fn();
    render(<PanelSongTiming panel={panel} span={span} lyricCues={cues} onPatch={onPatch} />);
    const end = screen.getByLabelText('Ends');
    fireEvent.change(end, { target: { value: '9' } });
    fireEvent.blur(end);
    expect(onPatch).not.toHaveBeenCalled();
    expect(end.value).toBe('14');
  });

  it('keeps an end typed as the field appears', () => {
    const end = renderAndTypeOnMount(<PanelSongTiming panel={panel} span={span} lyricCues={cues} onPatch={() => {}} />, 'Ends', '15');
    expect(end.value).toBe('15');
  });

  it('keeps a typed end when the song moves the panel, then follows the saved time', async () => {
    let settle;
    const onPatch = vi.fn(() => new Promise((resolve) => { settle = resolve; }));
    const timing = (endSec) => <PanelSongTiming panel={panel} span={{ ...span, endSec }} lyricCues={cues} onPatch={onPatch} />;
    const { rerender } = render(timing(14));
    const end = screen.getByLabelText('Ends');
    rerender(timing(14.5));
    expect(end.value).toBe('14.5');
    fireEvent.change(end, { target: { value: '15.25' } });
    rerender(timing(14.75));
    expect(end.value).toBe('15.25');
    await act(async () => { fireEvent.blur(end); });
    expect(onPatch).toHaveBeenLastCalledWith({ seconds: 5.25 });
    expect(end.value).toBe('15.25');
    rerender(timing(15.3)); // the board the save returned places the end elsewhere
    await act(async () => { settle(); });
    expect(end.value).toBe('15.3');
    rerender(timing(16));
    expect(end.value).toBe('16');
  });
});
