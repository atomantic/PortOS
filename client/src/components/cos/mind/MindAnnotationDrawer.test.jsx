import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

const api = vi.hoisted(() => ({
  addPersistentMindAnnotation: vi.fn(),
  acknowledgePersistentMindEvent: vi.fn(),
  promotePersistentMindEvent: vi.fn(),
}));
vi.mock('../../../services/apiAgents.js', () => api);

import MindAnnotationDrawer from './MindAnnotationDrawer.jsx';

const events = [
  { eventId: 'a', kind: 'mind.reply', sequence: 1, at: '2026-08-26T12:00:00.000Z', data: { displayText: 'Event A' } },
  { eventId: 'b', kind: 'mind.reply', sequence: 2, at: '2026-08-26T12:01:00.000Z', data: { displayText: 'Event B' } },
];

const renderDrawer = (selectedEventId, extra = {}) => {
  const props = {
    selectedEventId, closeSelectedEvent: vi.fn(), events, mind: { limits: { annotation: 100 } },
    appendLocalInput: vi.fn(), loadHistory: vi.fn().mockResolvedValue(undefined), setLifecycleError: vi.fn(), ...extra,
  };
  const view = render(<MindAnnotationDrawer {...props} />);
  return { ...view, props, select: (id) => view.rerender(<MindAnnotationDrawer {...props} selectedEventId={id} />) };
};

describe('MindAnnotationDrawer stale resolutions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the newly selected event draft when the previous event submit resolves', async () => {
    const pending = Promise.withResolvers();
    api.addPersistentMindAnnotation.mockReturnValueOnce(pending.promise);
    const { select } = renderDrawer('a');
    fireEvent.change(screen.getByLabelText('Add a note'), { target: { value: 'note for A' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add note' })); });

    select('b');
    fireEvent.change(screen.getByLabelText('Add a note'), { target: { value: 'draft for B' } });
    await act(async () => pending.resolve({ success: true }));

    expect(screen.getByLabelText('Add a note')).toHaveValue('draft for B');
  });

  it('does not show the previous event failure on the newly selected event', async () => {
    const pending = Promise.withResolvers();
    api.addPersistentMindAnnotation.mockReturnValueOnce(pending.promise);
    const { select } = renderDrawer('a');
    fireEvent.change(screen.getByLabelText('Add a note'), { target: { value: 'note for A' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add note' })); });

    select('b');
    await act(async () => pending.reject(new Error('A failed')));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not report an acknowledge failure after the event changed', async () => {
    const pending = Promise.withResolvers();
    api.acknowledgePersistentMindEvent.mockReturnValueOnce(pending.promise);
    const withRequest = [{ ...events[0], kind: 'mind.capability.request' }, events[1]];
    const { select, props } = renderDrawer('a', { events: withRequest });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' })); });

    select('b');
    await act(async () => pending.reject(new Error('nope')));
    expect(props.setLifecycleError).not.toHaveBeenCalledWith('nope');
  });

  it('does not update state after unmounting mid-submit', async () => {
    const pending = Promise.withResolvers();
    api.addPersistentMindAnnotation.mockReturnValueOnce(pending.promise);
    const { unmount, props } = renderDrawer('a');
    fireEvent.change(screen.getByLabelText('Add a note'), { target: { value: 'note' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add note' })); });
    unmount();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => pending.reject(new Error('late')));
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
    expect(props.loadHistory).not.toHaveBeenCalled();
  });
});

it('saves thumbs down and feedback on the specific wake without starting a turn', async () => {
  api.addPersistentMindAnnotation.mockResolvedValue({ success: true });
  const { props } = renderDrawer('a');
  fireEvent.change(screen.getByRole('textbox', { name: 'Feedback (optional)' }), { target: { value: 'Less repetition' } });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Thumbs down' })));
  expect(api.addPersistentMindAnnotation).toHaveBeenCalledWith(expect.objectContaining({
    targetEventId: 'a', rating: 'negative', text: 'Less repetition',
  }), { silent: true });
  expect(props.loadHistory).toHaveBeenCalled();
});
