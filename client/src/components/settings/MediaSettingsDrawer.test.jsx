import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import MediaSettingsDrawer from './MediaSettingsDrawer';

// The tab's own load/save lifecycle is covered by ImageGenTab.test.jsx; here it only reports form state.
let reportState;
vi.mock('./ImageGenTab', () => ({
  ImageGenTab: ({ onDirtyStateChange }) => {
    reportState = onDirtyStateChange;
    return <div>settings form</div>;
  },
}));

const renderDrawer = (onClose = vi.fn()) => {
  render(<MemoryRouter><MediaSettingsDrawer open onClose={onClose} /></MemoryRouter>);
  return onClose;
};
const setForm = (state) => act(() => reportState(state));

describe('MediaSettingsDrawer', () => {
  it('closes immediately when the form is clean', () => {
    const onClose = renderDrawer();
    fireEvent.click(screen.getByRole('button', { name: /Close settings/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('asks before closing a dirty form and keeps it open on Keep editing', () => {
    const onClose = renderDrawer();
    setForm({ isDirty: true, saving: false });
    fireEvent.click(screen.getByRole('button', { name: /Close settings/i }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Discard unsaved image generation settings?')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByText('Discard unsaved image generation settings?')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes after Discard is confirmed', () => {
    const onClose = renderDrawer();
    setForm({ isDirty: true, saving: false });
    fireEvent.click(screen.getByRole('button', { name: /Close settings/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores Esc and backdrop clicks while dirty', () => {
    const onClose = renderDrawer();
    setForm({ isDirty: true, saving: false });
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(document.querySelector('.absolute.inset-0.bg-black\\/60'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stays open on X, Esc and backdrop while a save is in flight', () => {
    const onClose = renderDrawer();
    setForm({ isDirty: true, saving: true });
    fireEvent.click(screen.getByRole('button', { name: /Close settings/i }));
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(document.querySelector('.absolute.inset-0.bg-black\\/60'));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByText('Discard unsaved image generation settings?')).toBeNull();
  });

  it('closes on a backdrop click when clean', () => {
    const onClose = renderDrawer();
    fireEvent.click(document.querySelector('.absolute.inset-0.bg-black\\/60'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Esc when clean', () => {
    const onClose = renderDrawer();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
