import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

const api = vi.hoisted(() => ({ getMusicVideoPublishPlatforms: vi.fn() }));
vi.mock('../../services/apiMusicVideo.js', () => api);

import TitleCardPanel from './TitleCardPanel.jsx';

const base = {
  id: 'mv-1', name: 'Example Song v2', composition: { mode: 'document' },
  lyricCues: [{ id: 'l1', text: 'first line', startSec: 7, endSec: 9 }],
};

// The board's local edit + save, as ProjectWorkspace.jsx wires them.
function Harness({ initial, onSave }) {
  const [project, setProject] = useState(initial);
  return <TitleCardPanel project={project} onEditLocal={(patch) => setProject((p) => ({ ...p, ...patch }))} onSave={onSave} onPreview={() => {}} />;
}

beforeEach(() => {
  api.getMusicVideoPublishPlatforms.mockReset();
  api.getMusicVideoPublishPlatforms.mockResolvedValue({ platforms: { distrokid: { enabled: true, account: 'Example Artist' } }, history: [] });
});

describe('TitleCardPanel', () => {
  // Catches the cleared box refilling with the default mid-typing: 4 cleared to "6" used to save 26.
  it('saves exactly the typed start time, and keeps it when left blank', async () => {
    const onSave = vi.fn().mockResolvedValue({});
    const user = userEvent.setup();
    render(<Harness initial={{ ...base, titleCard: { enabled: true, title: 'Example Song', startSec: 4, endSec: 9 } }} onSave={onSave} />);
    const start = screen.getByLabelText('In (s)');
    await user.clear(start);
    await user.type(start, '6');
    expect(start).toHaveValue(6);
    await user.tab();
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ startSec: 6 }) });
    await user.clear(start);
    await user.tab();
    expect(start).toHaveValue(6);
  });

  it('edits the two margins independently and clears a field back to automatic', async () => {
    const onSave = vi.fn().mockResolvedValue({});
    const user = userEvent.setup();
    render(<Harness initial={{ ...base, titleCard: { enabled: true, title: 'Example Song' } }} onSave={onSave} />);
    const x = screen.getByLabelText('Horizontal margin (%)');
    const y = screen.getByLabelText('Vertical margin (%)');
    expect(x).toHaveAttribute('placeholder', 'Auto');
    expect(x).toHaveValue(null);
    await user.type(x, '12.5');
    await user.tab();
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ marginXPct: 12.5, marginYPct: null }) });
    await user.type(y, '0');
    await user.tab();
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ marginXPct: 12.5, marginYPct: 0 }) });
    await user.clear(x);
    await user.tab();
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ marginXPct: null, marginYPct: 0 }) });
    await user.selectOptions(screen.getByLabelText('Position'), 'center');
    expect(screen.queryByLabelText('Vertical margin (%)')).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Position'), 'upper-right');
    expect(screen.getByLabelText('Vertical margin (%)')).toHaveValue(0);
  });

  it('turns on prefilled with the song title, the DistroKid artist, this year and a window ending before the first sung line', async () => {
    const onSave = vi.fn().mockResolvedValue({});
    render(<Harness initial={{ ...base, audioAnalysis: { durationSec: 120 } }} onSave={onSave} />);
    fireEvent.click(screen.getByLabelText(/Off/));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].titleCard).toMatchObject({
      enabled: true, title: 'Example Song', artist: 'Example Artist', year: String(new Date().getFullYear()), startSec: 1.5, endSec: 6.5, position: 'lower-left',
      style: 'mtv', quoteTitle: false, outro: true, outroStartSec: 114, outroEndSec: 119,
    });
    expect(await screen.findByLabelText('Song title')).toHaveValue('Example Song');
    expect(screen.getByLabelText('Quote the title')).not.toBeChecked();
    expect(screen.getByLabelText(/Also at the end/)).toBeChecked();
    expect(screen.getByLabelText('Look')).toHaveValue('mtv');
    expect(screen.queryByText(/A sung line starts/)).toBeNull();
  });

  it('toggles Roman numeral display without replacing the editable year', () => {
    const onSave = vi.fn().mockResolvedValue({});
    render(<Harness initial={{ ...base, titleCard: { enabled: true, title: 'Example Song', year: '2026' } }} onSave={onSave} />);
    const toggle = screen.getByLabelText('Roman numerals');
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ year: '2026', romanYear: true }) });
    expect(screen.getByLabelText('Year')).toHaveValue('2026');
    fireEvent.click(toggle);
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ year: '2026', romanYear: false }) });
  });

  it('re-enables the switch when the first save fails', async () => {
    const onSave = vi.fn().mockRejectedValue(new Error('offline'));
    render(<Harness initial={base} onSave={onSave} />);
    const toggle = screen.getByLabelText(/Off/);
    fireEvent.click(toggle);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /Live in the preview/ })).not.toBeDisabled());
  });

  it('flags a sung line under the card and ends the card before it in one tap', async () => {
    const onSave = vi.fn().mockResolvedValue({});
    render(<Harness initial={{ ...base, titleCard: { enabled: true, title: 'Example Song', startSec: 2, endSec: 10 } }} onSave={onSave} />);
    expect(screen.getByText(/A sung line starts at 0:07\.0 /)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'end it at 0:06.5' }));
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ startSec: 2, endSec: 6.5 }) });
    expect(screen.queryByText(/A sung line starts/)).toBeNull();
  });

  it('keeps the text when switched off and saves typed edits on blur', async () => {
    const onSave = vi.fn().mockResolvedValue({});
    render(<Harness initial={{ ...base, titleCard: { enabled: true, title: 'Example Song', startSec: 1, endSec: 5 } }} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText('Year'), { target: { value: '1984' } });
    fireEvent.blur(screen.getByLabelText('Year'));
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ year: '1984' }) });
    fireEvent.click(screen.getByLabelText(/Live in the preview/));
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ enabled: false, title: 'Example Song', year: '1984' }) });
    expect(screen.queryByLabelText('Song title')).toBeNull();
  });

  it('switches to the classic MTV lower third and offers its bar colour', () => {
    const onSave = vi.fn().mockResolvedValue({});
    render(<Harness initial={{ ...base, titleCard: { enabled: true, title: 'Example Song', startSec: 1, endSec: 5 } }} onSave={onSave} />);
    expect(screen.queryByLabelText('Bar')).toBeNull();
    fireEvent.change(screen.getByLabelText('Look'), { target: { value: 'mtv' } });
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ style: 'mtv', title: 'Example Song' }) });
    expect(screen.getByLabelText('Bar')).toBeInTheDocument();
  });

  // Uniquely catches a fade or slide control saving the wrong field, the slide's numbers offered while
  // nothing slides, and a card saved with one fade having its fade out dragged along with its fade in.
  it('sets the fade in and the fade out apart, and the slide\'s side, time and distance', () => {
    const onSave = vi.fn().mockResolvedValue({});
    render(<Harness initial={{ ...base, titleCard: { enabled: true, title: 'Example Song', startSec: 1, endSec: 5, fadeSec: 0.5 } }} onSave={onSave} />);
    expect(screen.getByLabelText('Fade in (s)')).toHaveValue(0.5);
    expect(screen.getByLabelText('Fade out (s)')).toHaveValue(0.5);
    fireEvent.change(screen.getByLabelText('Fade in (s)'), { target: { value: '2' } });
    expect(screen.getByLabelText('Fade out (s)')).toHaveValue(0.5);
    fireEvent.blur(screen.getByLabelText('Fade in (s)'));
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ fadeSec: 2, fadeOutSec: 0.5 }) });
    fireEvent.change(screen.getByLabelText('Fade out (s)'), { target: { value: '1.5' } });
    fireEvent.blur(screen.getByLabelText('Fade out (s)'));
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ fadeSec: 2, fadeOutSec: 1.5 }) });

    expect(screen.getByLabelText('Slide in')).toHaveValue('none');
    expect(screen.queryByLabelText('Slide time (s)')).toBeNull();
    expect(screen.queryByLabelText('Slide distance (% of frame width)')).toBeNull();
    fireEvent.change(screen.getByLabelText('Slide in'), { target: { value: 'left' } });
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ slideIn: 'left', slideSec: 0.8, slidePct: 12 }) });
    fireEvent.change(screen.getByLabelText('Slide time (s)'), { target: { value: '1.2' } });
    fireEvent.blur(screen.getByLabelText('Slide time (s)'));
    fireEvent.change(screen.getByLabelText('Slide distance (% of frame width)'), { target: { value: '20' } });
    fireEvent.blur(screen.getByLabelText('Slide distance (% of frame width)'));
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ slideIn: 'left', slideSec: 1.2, slidePct: 20, fadeSec: 2, fadeOutSec: 1.5 }) });
    fireEvent.change(screen.getByLabelText('Slide in'), { target: { value: 'none' } });
    expect(screen.queryByLabelText('Slide time (s)')).toBeNull();
  });

  // Covers the steady-by-default contract across looks, explicit overrides and availability on composed cuts.
  it('keeps every title card steady over film effects by default, preserves the choice across look switches, and lets the director toggle it on composed cuts', () => {
    const onSave = vi.fn().mockResolvedValue({});
    const titleCard = { enabled: true, title: 'Example Song', startSec: 1, endSec: 5 };
    const { unmount } = render(<Harness initial={{ ...base, titleCard }} onSave={onSave} />);
    const steady = () => screen.getByLabelText('Keep steady');
    expect(steady()).toBeChecked();
    expect(steady()).toHaveAccessibleDescription('Draws the card over the film look and shot effects, so weave, flicker and grain do not touch it.');
    fireEvent.change(screen.getByLabelText('Look'), { target: { value: 'mtv' } });
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ style: 'mtv', steady: true }) });
    expect(steady()).toBeChecked();
    fireEvent.change(screen.getByLabelText('Look'), { target: { value: 'outline' } });
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ style: 'outline', steady: true }) });
    expect(steady()).toBeChecked();
    fireEvent.click(steady());
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ style: 'outline', steady: false }) });
    fireEvent.change(screen.getByLabelText('Look'), { target: { value: 'mtv' } });
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ style: 'mtv', steady: false }) });
    fireEvent.click(steady());
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ style: 'mtv', steady: true }) });
    unmount();

    render(<Harness initial={{ ...base, composition: { mode: 'composed' }, titleCard: { ...titleCard, style: 'mtv' } }} onSave={onSave} />);
    expect(screen.getByLabelText('Keep steady')).toBeChecked();
    fireEvent.click(screen.getByLabelText('Keep steady'));
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ steady: false }) });
    // The slide and the fades are drawn by the card itself, so a composed cut keeps them.
    expect(screen.getByLabelText('Slide in')).toBeInTheDocument();
    expect(screen.getByLabelText('Fade out (s)')).toBeInTheDocument();
  });

  it('optionally shows the card again at the end, timed from the song length', () => {
    const onSave = vi.fn().mockResolvedValue({});
    const card = { enabled: true, title: 'Example Song', startSec: 2, endSec: 6 };
    const { unmount } = render(<Harness initial={{ ...base, titleCard: card }} onSave={onSave} />);
    expect(screen.getByLabelText(/Also at the end/)).toBeDisabled();
    unmount();
    render(<Harness initial={{ ...base, audioAnalysis: { durationSec: 200 }, titleCard: card }} onSave={onSave} />);
    const outro = screen.getByLabelText(/Also at the end · Optional/);
    expect(outro).not.toBeChecked();
    expect(screen.queryByLabelText('End in (s)')).toBeNull();
    fireEvent.click(outro);
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ outro: true, outroStartSec: 195, outroEndSec: 199 }) });
    expect(screen.getByLabelText('End in (s)')).toHaveValue(195);
    fireEvent.change(screen.getByLabelText('End out (s)'), { target: { value: '198' } });
    fireEvent.blur(screen.getByLabelText('End out (s)'));
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ outroStartSec: 195, outroEndSec: 198 }) });
  });

  it('says where a Blender film shows the card, and flags a render style that never draws it', () => {
    const titleCard = { enabled: true, title: 'Example Song', startSec: 1, endSec: 5 };
    const { unmount } = render(<Harness initial={{ ...base, composition: { mode: 'blender' }, titleCard }} onSave={vi.fn()} />);
    expect(screen.getByLabelText(/In cuts and the final render · 0:01\.0–0:05\.0/)).toBeChecked();
    expect(screen.queryByText(/does not draw the title card/)).toBeNull();
    unmount();
    render(<Harness initial={{ ...base, composition: { mode: 'concat' }, titleCard }} onSave={vi.fn()} />);
    expect(screen.getByText(/does not draw the title card/)).toBeInTheDocument();
  });

  it('picks a font from swatches drawn in each face', () => {
    const onSave = vi.fn().mockResolvedValue({});
    render(<Harness initial={{ ...base, titleCard: { enabled: true, title: 'Example Song', startSec: 1, endSec: 5 } }} onSave={onSave} />);
    const pacifico = screen.getByRole('radio', { name: 'Pacifico' });
    expect(pacifico.style.fontFamily).toContain('MV Title Pacifico');
    fireEvent.click(pacifico);
    expect(onSave).toHaveBeenLastCalledWith({ titleCard: expect.objectContaining({ font: 'pacifico' }) });
    expect(screen.getByRole('radio', { name: 'Pacifico' })).toHaveAttribute('aria-checked', 'true');
  });
});
