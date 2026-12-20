import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import LyricsPanel from './LyricsPanel.jsx';

const PROJECT = {
  id: 'mv-1',
  trackId: 't1',
  vocalStemFilename: 'vocal.wav',
  lyricCues: [{
    id: 'lc-1',
    text: 'walking home',
    startSec: 1,
    endSec: 2,
    words: [
      { w: 'walking', startSec: 1, endSec: 1.4, conf: 'matched' },
      { w: 'home', startSec: 1.4, endSec: 2, conf: 'interpolated' },
    ],
  }],
};

function renderPanel(overrides = {}) {
  const props = {
    project: PROJECT,
    onEditLocal: vi.fn(),
    onSave: vi.fn(),
    onImport: vi.fn(),
    onAlign: vi.fn(),
    ...overrides,
  };
  render(<LyricsPanel {...props} />);
  return props;
}

describe('LyricsPanel word alignment', () => {
  it('saves exact first-word starts and multiple boundaries together, preserving the cue and rejecting reversed ranges', () => {
    const { onSave } = renderPanel();
    fireEvent.change(screen.getByLabelText('Start of word 1 (walking), line 1'), { target: { value: '0.82' } });
    fireEvent.change(screen.getByLabelText('End of word 1 (walking), line 1'), { target: { value: '1.25' } });
    fireEvent.change(screen.getByLabelText('Start of word 2 (home), line 1'), { target: { value: '1.3' } });
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save word times for line 1' }));
    expect(onSave).toHaveBeenCalledWith({ lyricCues: [{ ...PROJECT.lyricCues[0], words: [
      { ...PROJECT.lyricCues[0].words[0], startSec: 0.82, endSec: 1.25, conf: 'manual' },
      { ...PROJECT.lyricCues[0].words[1], startSec: 1.3, conf: 'manual' },
    ] }] });
    onSave.mockClear();
    fireEvent.change(screen.getByLabelText('End of word 2 (home), line 1'), { target: { value: '1.2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save word times for line 1' }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('at least 0.02 seconds');
  });
  it('does not align until Align words is clicked, and shows the whisper setup error', async () => {
    const onAlign = vi.fn().mockRejectedValue(new Error(
      'Speech-to-text is not running. Enable the local whisper server in Settings → Voice, then try Align words again.',
    ));
    renderPanel({ onAlign });
    expect(onAlign).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Align words' }));
    expect(onAlign).toHaveBeenCalledWith(undefined);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Settings → Voice/);
  });

  it('explains Intel host limits before alignment and retains timing edits after refusal', async () => {
    const onAlign = vi.fn().mockRejectedValue(new Error('MMS_FA lyric alignment is unsupported on Intel macOS. Import LRC/SRT/WebVTT timings.'));
    const { onSave } = renderPanel({ onAlign });
    expect(screen.getByText(/Local MMS_FA alignment is unsupported/)).toHaveTextContent('machine running PortOS, not your browser');
    expect(onAlign).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Align words' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('unsupported on Intel macOS');
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Start of word 1 (walking), line 1'), { target: { value: '0.9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save word times for line 1' }));
    expect(onSave).toHaveBeenCalledWith({ lyricCues: [{ ...PROJECT.lyricCues[0], words: [
      { ...PROJECT.lyricCues[0].words[0], startSec: 0.9, conf: 'manual' }, PROJECT.lyricCues[0].words[1],
    ] }] });
  });

  it('requires named model consent before separating a missing stem, and supports declining', () => {
    const { onAlign } = renderPanel({ project: { ...PROJECT, vocalStemFilename: null } });
    fireEvent.click(screen.getByRole('button', { name: 'Align words' }));
    expect(onAlign).not.toHaveBeenCalled();
    expect(screen.getByText(/Demucs htdemucs_ft/)).toHaveTextContent('MMS_FA');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onAlign).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Re-align line 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Separate and align' }));
    expect(onAlign).toHaveBeenCalledWith('lc-1', { separateVocals: true });
  });

  it('flags only measured low confidence, and clears the badge data when the lyric text changes', () => {
    const cues = [
      { ...PROJECT.lyricCues[0], matched: 0.4 },
      { id: 'b', text: 'new line', startSec: null, endSec: null },
      { id: 'c', text: 'confident line', startSec: 5, endSec: 6, matched: 0.5 },
    ];
    const { onEditLocal } = renderPanel({ project: { ...PROJECT, lyricCues: cues } });
    expect(screen.getAllByText('Low confidence — check by ear')).toHaveLength(1);
    fireEvent.change(screen.getByRole('textbox', { name: 'Line 1 text' }), { target: { value: 'changed line' } });
    expect(onEditLocal.mock.lastCall[0].lyricCues[0].matched).toBeUndefined();
    expect(onEditLocal.mock.lastCall[0].lyricCues[0].words).toBeUndefined();
  });

  it('re-aligns one line and nudges a word boundary into the save', () => {
    const { onAlign, onSave } = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Re-align line 1' }));
    expect(onAlign).toHaveBeenCalledWith('lc-1');
    expect(screen.getByText('home').className).toMatch(/text-port-warning/);
    expect(screen.getByText('walking').className).toMatch(/text-port-accent/);
    fireEvent.click(screen.getByRole('button', { name: 'Nudge the end of walking later' }));
    expect(onSave).toHaveBeenCalledWith({
      lyricCues: [{
        ...PROJECT.lyricCues[0],
        words: [
          { w: 'walking', startSec: 1, endSec: 1.45, conf: 'manual' },
          { w: 'home', startSec: 1.45, endSec: 2, conf: 'manual' },
        ],
      }],
    });
  });
});

describe('LyricsPanel hand-set words', () => {
  const handProject = {
    ...PROJECT,
    lyricCues: [{ ...PROJECT.lyricCues[0], words: [
      { w: 'walking', startSec: 1, endSec: 1.4, conf: 'manual' },
      { w: 'home', startSec: 1.4, endSec: 2, conf: 'interpolated' },
    ] }],
  };

  it('shows a hand-set word as "Set by hand" and counts them on the line', () => {
    renderPanel({ project: handProject });
    expect(screen.getByText('walking').getAttribute('title')).toBe('Set by hand');
    expect(screen.getByText('walking').className).toMatch(/text-port-accent/);
    expect(screen.getByText('home').getAttribute('title')).toMatch(/^Interpolated/);
    expect(screen.getByText('1 set by hand')).toBeTruthy();
  });

  it('marks only the words whose exact times changed as hand-set', () => {
    const { onSave } = renderPanel();
    fireEvent.change(screen.getByLabelText(/^End of word 1/), { target: { value: '1.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save word times for line 1' }));
    expect(onSave.mock.lastCall[0].lyricCues[0].words).toEqual([
      { w: 'walking', startSec: 1, endSec: 1.5, conf: 'manual' },
      { w: 'home', startSec: 1.4, endSec: 2, conf: 'interpolated' },
    ]);
  });

  it('asks before a line re-align replaces hand-set words', () => {
    const { onAlign } = renderPanel({ project: handProject });
    fireEvent.click(screen.getByRole('button', { name: 'Re-align line 1' }));
    expect(onAlign).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/replaces 1 hand-set word time\./);
    fireEvent.click(screen.getByRole('button', { name: 'Replace and re-align' }));
    expect(onAlign).toHaveBeenCalledWith('lc-1');
  });

  it('plays a word from its row against the preview audio, from 0.5 s before to 0.3 s after', () => {
    const audio = document.createElement('audio');
    audio.setAttribute('aria-label', 'Preview track audio');
    audio.play = vi.fn(() => Promise.resolve());
    audio.pause = vi.fn();
    document.body.appendChild(audio);
    renderPanel({ project: { ...PROJECT, lyricCues: [{ ...PROJECT.lyricCues[0], words: [
      { w: 'walking', startSec: 2, endSec: 2.4, conf: 'matched' }, { w: 'home', startSec: 2.4, endSec: 3, conf: 'matched' }] }] } });
    fireEvent.click(screen.getByRole('button', { name: 'Play word 1 (walking), line 1' }));
    expect(audio.currentTime).toBe(1.5);
    expect(audio.play).toHaveBeenCalledOnce();
    audio.currentTime = 2.8;
    audio.dispatchEvent(new Event('timeupdate'));
    expect(audio.pause).toHaveBeenCalledOnce();
    audio.remove();
  });
});

describe('LyricsPanel track lyrics', () => {
  it('offers the linked track\'s lyric sheet, and shows its sections and directions over the lines', () => {
    const onImportTrack = vi.fn();
    renderPanel({
      onImportTrack,
      project: {
        ...PROJECT,
        lyricMarkers: [
          { type: 'section', label: 'Chorus', kind: 'chorus', line: 0 },
          { type: 'direction', label: 'Whispered spoken', kind: 'whispered', line: 0 },
        ],
      },
    });
    expect(screen.getByText('Chorus')).toBeTruthy();
    expect(screen.getByText('[Whispered spoken]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Use track lyrics/ }));
    expect(onImportTrack).toHaveBeenCalledOnce();
  });

  it('has no track-lyrics button without a linked track', () => {
    renderPanel({ onImportTrack: vi.fn(), project: { ...PROJECT, trackId: null } });
    expect(screen.queryByRole('button', { name: /Use track lyrics/ })).toBeNull();
  });
});

describe('LyricsPanel singer', () => {
  it('shows a line\'s singer and edits it without touching its words', () => {
    const project = { ...PROJECT, lyricCues: [{ ...PROJECT.lyricCues[0], voice: 'Singer A' }] };
    const { onEditLocal } = renderPanel({ project });
    const input = screen.getByLabelText('Line 1 singer');
    expect(input).toHaveValue('Singer A');
    fireEvent.change(input, { target: { value: 'Singer B' } });
    expect(onEditLocal).toHaveBeenCalledWith({ lyricCues: [{ ...project.lyricCues[0], voice: 'Singer B' }] });
  });
});

describe('LyricsPanel lines the sheet check could not confirm', () => {
  const unconfirmedProject = { ...PROJECT, lyricCues: [{ ...PROJECT.lyricCues[0], unconfirmed: true }] };
  it('drops the unconfirmed mark when the line time is edited', () => {
    const { onEditLocal } = renderPanel({ project: unconfirmedProject });
    fireEvent.change(screen.getByLabelText('Line 1 start (s)'), { target: { value: '1.5' } });
    const [{ lyricCues }] = onEditLocal.mock.calls.at(-1);
    expect(lyricCues[0].startSec).toBe(1.5);
    expect('unconfirmed' in lyricCues[0]).toBe(false);
  });
  it('drops the unconfirmed mark when exact word times are saved', () => {
    const { onSave } = renderPanel({ project: unconfirmedProject });
    fireEvent.change(screen.getByLabelText('End of word 1 (walking), line 1'), { target: { value: '1.3' } });
    fireEvent.change(screen.getByLabelText('Start of word 2 (home), line 1'), { target: { value: '1.3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save word times for line 1' }));
    expect('unconfirmed' in onSave.mock.calls.at(-1)[0].lyricCues[0]).toBe(false);
  });
});

it('skips unedited lyric and phrase blurs, then saves each edited list once', () => {
  const project = { ...PROJECT, phrases: [{ id: 'p1', label: 'Intro', startSec: 0, endSec: 1 }] };
  const onSave = vi.fn();
  const onEditLocal = (patch) => {
    Object.assign(project, patch);
    view.rerender(<LyricsPanel {...props} />);
  };
  const props = { project, onEditLocal, onSave, onImport: vi.fn() };
  const view = render(<LyricsPanel {...props} />);
  for (const label of ['Line 1 start (s)', 'Line 1 text', 'Phrase 1 start (s)', 'Phrase 1 label']) {
    fireEvent.blur(screen.getByLabelText(label));
  }
  expect(onSave).not.toHaveBeenCalled();
  for (const [label, value] of [['Line 1 start (s)', '1.1'], ['Phrase 1 label', 'Verse']]) {
    const input = screen.getByLabelText(label);
    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);
    fireEvent.blur(input);
  }
  expect(onSave).toHaveBeenCalledTimes(2);
  expect(onSave.mock.calls[0][0].lyricCues[0].startSec).toBe(1.1);
  expect(onSave.mock.calls[1][0].phrases[0].label).toBe('Verse');
});

it('plays a timed line and stops at its end, with no play action for untimed lines', () => {
  const audio = document.createElement('audio');
  audio.setAttribute('aria-label', 'Preview track audio');
  audio.play = vi.fn(() => Promise.resolve());
  audio.pause = vi.fn();
  document.body.appendChild(audio);
  renderPanel({ project: { ...PROJECT, lyricCues: [...PROJECT.lyricCues, { id: 'untimed', text: 'later' }] } });
  fireEvent.click(screen.getByRole('button', { name: 'Play line 1' }));
  expect(audio.currentTime).toBe(1);
  expect(audio.play).toHaveBeenCalledOnce();
  expect(screen.queryByRole('button', { name: 'Play line 2' })).toBeNull();
  audio.currentTime = 2;
  audio.dispatchEvent(new Event('timeupdate'));
  expect(audio.pause).toHaveBeenCalledOnce();
  audio.remove();
});
