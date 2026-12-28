import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import {
  editFullText, editShot, findVoices, fullScreenplay, openFilm, openPanel, panel, rehearseButton, savedWork,
  soundtrackAudio, workspaceLayoutButton,
} from '../../test/filmPageMocks.jsx';

const readButton = () => screen.queryByRole('button', { name: 'Read & edit script' });
const tab = (name) => screen.getByRole('tab', { name });
const onStage = () => waitFor(() => expect(readButton()).toBeInTheDocument());
const recordBlock = () => screen.queryByTitle('Open a saved draft in the editor to record.')
  ?? screen.queryByText('Open a saved draft in the editor to record.');

describe('Film Stage tab while the script is open (#27404)', () => {
  it.each([
    ['Read & edit script', () => fireEvent.click(readButton()), 1280],
    ['Edit shot', () => { fireEvent.click(readButton()); editShot(); }, 1280],
    ['Read & edit script on a phone', () => fireEvent.click(readButton()), 390],
  ])('returns to the Stage after %s', async (_name, enter, width) => {
    const spy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
    try {
      await openFilm(savedWork(), '/film/example/shot/pier');
      enter();
      await waitFor(rehearseButton);
      openPanel('stage');
      await onStage();
      expect(tab(/Stage/)).toHaveAttribute('aria-selected', 'true');
      expect(recordBlock()).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('changes the shot with the arrow keys and keeps unsaved script text', async () => {
    await openFilm(savedWork());
    fireEvent.click(readButton());
    await waitFor(rehearseButton);
    editFullText();
    const body = fullScreenplay().value.replace('My return.', 'We came back.');
    fireEvent.change(fullScreenplay(), { target: { value: body } });
    openPanel('stage');
    await onStage();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByText('Come in.', { selector: 'blockquote' })).toBeInTheDocument());
    fireEvent.click(readButton());
    await waitFor(() => expect(tab(/Script/)).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByRole('button', { name: 'Save script' })).toBeInTheDocument();
    expect(screen.getAllByText(/We came back\./).length).toBeGreaterThan(0);
  });

  it('leaves the script when a take is auditioned, and plays it from its cue', async () => {
    const cue = { role: 'effects', id: 'door', filename: 'door.wav', label: 'Door', offsetSec: 0, gain: 1, muted: false,
      anchorShotId: 'cabin', anchorAtSec: 4, takes: [{ filename: 'knock.wav', label: 'Knock', durationSec: 2 }] };
    await openFilm(savedWork({ soundtrack: { revision: 'r1', tracks: [cue] } }), '/film/example/shot/pier');
    openPanel('soundtrack');
    await findVoices();
    fireEvent.click(readButton());
    await waitFor(rehearseButton);
    fireEvent.click(panel('soundtrack').getByRole('button', { name: 'Audition Knock' }));
    await onStage();
    expect(recordBlock()).toBeNull();
    // The cue starts with the second shot, so the route names it and the playhead is running from there.
    expect(screen.getByText('Come in.', { selector: 'blockquote' })).toBeInTheDocument();
    expect(panel('stage').getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    expect(soundtrackAudio('door')).toHaveAttribute('src', '/data/music/knock.wav');
  });

  it('brings a phone to the Stage when a take is auditioned from the Soundtrack panel', async () => {
    const spy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    try {
      const cue = { role: 'effects', id: 'door', filename: 'door.wav', label: 'Door', offsetSec: 0, gain: 1, muted: false,
        anchorShotId: 'cabin', anchorAtSec: 4, takes: [{ filename: 'knock.wav', label: 'Knock', durationSec: 2 }] };
      await openFilm(savedWork({ soundtrack: { revision: 'r1', tracks: [cue] } }), '/film/example/shot/pier');
      openPanel('soundtrack');
      await findVoices();
      expect(tab(/Soundtrack/)).toHaveAttribute('aria-selected', 'true');
      fireEvent.click(panel('soundtrack').getByRole('button', { name: 'Audition Knock' }));
      await waitFor(() => expect(tab(/Stage/)).toHaveAttribute('aria-selected', 'true'));
      expect(panel('stage').getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    } finally {
      spy.mockRestore();
    }
  });

  it('stays on the script when Script and Stage are in separate panes', async () => {
    await openFilm(savedWork());
    fireEvent.click(workspaceLayoutButton());
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Split script/ }));
    fireEvent.click(readButton());
    await waitFor(rehearseButton);
    expect(tab(/Script/)).toHaveAttribute('aria-selected', 'true');
    expect(tab(/Stage/)).toHaveAttribute('aria-selected', 'true');
    expect(readButton()).toBeNull();
  });
});
