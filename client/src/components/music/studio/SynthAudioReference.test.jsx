import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import SynthAudioReference from './SynthAudioReference';
import { analyzeSynthReference } from '../../../services/apiMusic.js';

const youtube = vi.hoisted(() => ({ onComplete: null }));

vi.mock('../../../services/apiMusic.js', () => ({ analyzeSynthReference: vi.fn() }));
vi.mock('../../../services/apiTracks.js', () => ({
  listTrackSummaries: vi.fn(async () => [{ id: 'library-track', title: 'Library harmony', audioFilename: 'harmony.wav' }]),
  trackAudioUrl: (filename) => `/data/music/${filename}`,
}));
vi.mock('../../../hooks/useYoutubeTrackImport.js', () => ({
  default: ({ onComplete }) => {
    youtube.onComplete = onComplete;
    return { active: false, start: vi.fn(), cancel: vi.fn() };
  },
}));

// The parent owns the summary, so the harness keeps it the way the designer does.
function Harness({ onChange }) {
  const [summary, setSummary] = useState('');
  return (<>
    <button type="button">Elsewhere on the page</button>
    <SynthAudioReference summary={summary} onChange={(next) => { onChange(next); setSummary(next); }} />
  </>);
}
const renderReference = () => {
  const onChange = vi.fn();
  render(<Harness onChange={onChange} />);
  screen.getByText('Reference audio').closest('details').open = true;
  return onChange;
};
const panelButton = (name) => screen.getByRole('button', { name });

beforeEach(() => {
  vi.clearAllMocks();
  analyzeSynthReference.mockResolvedValue({ summary: 'Estimated key: C major.', audioFilename: 'harmony.wav' });
});
afterEach(() => { cleanup(); });

describe('SynthAudioReference focus', () => {
  it('keeps the keyboard on Choose library track after a library track is picked', async () => {
    const user = userEvent.setup();
    renderReference();
    await user.click(panelButton('Choose library track'));
    await user.click(await screen.findByRole('radio', { name: /Library harmony/ }));
    await user.click(screen.getByRole('button', { name: 'Select track' }));

    await waitFor(() => expect(screen.getByLabelText('Reference audio playback')).toHaveAttribute('src', '/data/music/harmony.wav'));
    expect(document.activeElement).toBe(panelButton('Choose library track'));
  });

  it('moves the keyboard from Remove reference to Choose library track', async () => {
    const user = userEvent.setup();
    renderReference();
    await user.click(panelButton('Choose library track'));
    await user.click(await screen.findByRole('radio', { name: /Library harmony/ }));
    await user.click(screen.getByRole('button', { name: 'Select track' }));
    await waitFor(() => expect(screen.getByLabelText('Reference audio playback')).toBeInTheDocument());

    const remove = panelButton('Remove reference');
    act(() => remove.focus());
    await user.keyboard('{Enter}');

    expect(screen.queryByRole('button', { name: 'Remove reference' })).toBeNull();
    expect(document.activeElement).toBe(panelButton('Choose library track'));
  });

  it('ignores a press on Remove reference while the reference is still analyzing', async () => {
    const user = userEvent.setup();
    let finish;
    analyzeSynthReference.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const onChange = renderReference();
    await user.click(panelButton('Choose library track'));
    await user.click(await screen.findByRole('radio', { name: /Library harmony/ }));
    await user.click(screen.getByRole('button', { name: 'Select track' }));

    const remove = panelButton('Remove reference');
    expect(remove).toHaveAttribute('aria-disabled', 'true');
    onChange.mockClear();
    await user.click(remove);
    expect(screen.getByRole('button', { name: 'Remove reference' })).toBe(remove);
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => finish({ summary: 'Estimated key: C major.', audioFilename: 'harmony.wav' }));
  });

  it('leaves the keyboard where it is when a YouTube import completes while the user is elsewhere', async () => {
    const user = userEvent.setup();
    renderReference();
    await user.click(screen.getByRole('button', { name: 'Elsewhere on the page' }));

    await act(async () => youtube.onComplete({ id: 'imported-track', title: 'Reference sketch', renders: [] }));

    await waitFor(() => expect(screen.getByLabelText('Reference audio playback')).toBeInTheDocument());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Elsewhere on the page' }));
  });
});
