import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import NarrativeEventsEditor from './NarrativeEventsEditor.jsx';

const event = (patch) => ({
  id: 'mne-1', name: 'Flash', kind: 'reveal', anchor: { kind: 'time', atSec: 0 }, durationSec: 1,
  narrativeFunction: 'Reveal the lamp', mediumRationale: 'Graphic over footage', ...patch,
});

function setup(narrativeEvents) {
  const onSave = vi.fn();
  const project = { id: 'mv-1', composition: { narrativeEvents, reactiveSections: [] }, lyricCues: [] };
  const view = render(<NarrativeEventsEditor project={project} onSave={onSave} onPendingChange={vi.fn()} />);
  return { onSave, user: userEvent.setup(), ...view };
}

const savedEvents = (onSave) => onSave.mock.calls.at(-1)[0].narrativeEvents;

describe('NarrativeEventsEditor numeric boxes', () => {
  it('keeps a typed minus sign on a counter value one key at a time', async () => {
    const { onSave, user } = setup([event({ kind: 'counter-change', fromValue: 0, toValue: 10 })]);
    const before = screen.getByLabelText('Counter before');
    await user.clear(before);
    await user.type(before, '-5');
    expect(before).toHaveValue(-5);
    await user.click(screen.getByRole('button', { name: 'Save event bindings' }));
    expect(savedEvents(onSave)[0]).toMatchObject({ fromValue: -5, toValue: 10 });
  });

  it('saves a cleared counter value as absent rather than zero', async () => {
    const { onSave, user } = setup([event({ kind: 'counter-change', fromValue: 4, toValue: 10 })]);
    const before = screen.getByLabelText('Counter before');
    await user.clear(before);
    await user.click(screen.getByRole('button', { name: 'Save event bindings' }));
    // The saved JSON body omits the key, which is what the server stores as absent.
    expect(JSON.parse(JSON.stringify(savedEvents(onSave)[0]))).not.toHaveProperty('fromValue');
  });

  it('keeps a leading decimal point on the song time one key at a time', async () => {
    const { onSave, user } = setup([event({ anchor: { kind: 'time', atSec: 3 } })]);
    const song = screen.getByLabelText('Song seconds');
    await user.clear(song);
    await user.type(song, '.5');
    expect(song).toHaveValue(0.5);
    await user.click(screen.getByRole('button', { name: 'Save event bindings' }));
    expect(savedEvents(onSave)[0].anchor).toEqual({ kind: 'time', atSec: 0.5 });
  });
});
