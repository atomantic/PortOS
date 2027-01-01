import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import MediaSettingsDrawer from './MediaSettingsDrawer';

vi.mock('../../services/apiSystem.js', () => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  patchSettingsSlice: vi.fn(),
}));
vi.mock('../ui/Toast');

import { getSettings, updateSettings } from '../../services/apiSystem.js';

// The tab's own load/save lifecycle is covered by ImageGenTab.test.jsx; here it only reports form state.
let reportState;
vi.mock('./ImageGenTab', () => ({
  ImageGenTab: ({ onDirtyStateChange }) => {
    reportState = onDirtyStateChange;
    return <div>settings form</div>;
  },
}));

const renderDrawer = async (onClose = vi.fn()) => {
  render(<MemoryRouter><MediaSettingsDrawer open onClose={onClose} /></MemoryRouter>);
  await act(async () => {});
  return onClose;
};
const setForm = (state) => act(() => reportState(state));

beforeEach(() => {
  vi.clearAllMocks();
  getSettings.mockResolvedValue({});
  updateSettings.mockResolvedValue({});
});

describe('MediaSettingsDrawer', () => {
  it('closes immediately when the form is clean', async () => {
    const onClose = await renderDrawer();
    fireEvent.click(screen.getByRole('button', { name: 'Close Media Gen Settings' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('asks before closing a dirty form and keeps it open on Keep editing', async () => {
    const onClose = await renderDrawer();
    setForm({ isDirty: true, saving: false });
    fireEvent.click(screen.getByRole('button', { name: 'Close Media Gen Settings' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Discard unsaved media settings?')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByText('Discard unsaved media settings?')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes after Discard is confirmed', async () => {
    const onClose = await renderDrawer();
    setForm({ isDirty: true, saving: false });
    fireEvent.click(screen.getByRole('button', { name: 'Close Media Gen Settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores Esc and backdrop clicks while dirty', async () => {
    const onClose = await renderDrawer();
    setForm({ isDirty: true, saving: false });
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(document.querySelector('.absolute.inset-0.bg-black\\/60'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stays open on X, Esc and backdrop while a save is in flight', async () => {
    const onClose = await renderDrawer();
    setForm({ isDirty: true, saving: true });
    fireEvent.click(screen.getByRole('button', { name: 'Close Media Gen Settings' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(document.querySelector('.absolute.inset-0.bg-black\\/60'));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByText('Discard unsaved media settings?')).toBeNull();
  });

  it('closes on a backdrop click when clean', async () => {
    const onClose = await renderDrawer();
    fireEvent.click(document.querySelector('.absolute.inset-0.bg-black\\/60'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Esc when clean', async () => {
    const onClose = await renderDrawer();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('reads, validates, and saves the video audio track limit with unsaved-change protection', async () => {
    const onClose = await renderDrawer();
    const input = screen.getByRole('spinbutton', { name: 'Audio track limit' });
    expect(input).toHaveValue(300);

    const button = screen.getByRole('button', { name: 'Save track limit' });
    expect(button).toBeDisabled();

    fireEvent.change(input, { target: { value: '1.5' } });
    expect(button).toBeDisabled();
    expect(screen.getByText('Enter a positive whole number.')).toBeTruthy();

    // Unsaved edit guards dismissal until discarded or saved.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close Media Gen Settings' }));
    expect(screen.getByText('Discard unsaved media settings?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));

    fireEvent.change(input, { target: { value: '425' } });
    expect(button).toBeEnabled();
    await act(async () => { fireEvent.click(button); });
    expect(updateSettings).toHaveBeenCalledWith({ videoAudioTrackLimit: 425 }, { silent: true });
    expect(button).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Close Media Gen Settings' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
